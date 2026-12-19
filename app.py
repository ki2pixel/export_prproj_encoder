"""Interface web de pilotage (Flask) — version Linux / prproj2ffmpeg.

Le process Flask embarque les deux tâches de fond :
- le moniteur d'exports (`monitor_exports_and_move.py`) : déplace les MP4 terminés vers le dossier projet ;
- l'encodeur (`encoder_worker.py`) : encode les projets Premiere `.prproj` via `prproj2ffmpeg.py`
  (ffmpeg, accélération NVENC avec repli logiciel).

Le script de soumission (`submit_to_watchfolder.py`) est lancé en sous-processus (comme sur Windows),
ce qui permet de l'arrêter et de suivre sa sortie en temps réel via SSE.
"""
import atexit
import hmac
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta
from functools import wraps
from pathlib import Path

from flask import Flask, Response, jsonify, redirect, render_template, request, session, url_for

import encoder_worker
import monitor_exports_and_move
from config import (
    API_PASSWORD,
    API_USER,
    BASE_SCAN_FOLDER,
    ECPROJ_TO_PRPROJ_PYTHON,
    FLASK_DEBUG,
    FLASK_HOST,
    FLASK_PORT,
    FOLDER_KEYWORD,
    INPUT_EXTENSIONS,
    JOBS_DB_FILE,
    LOGS_DIRECTORY,
    OUTPUT_EXTENSION,
    OUTPUT_FILENAME_FORMAT,
    PRPROJ2FFMPEG_BITRATE,
    PRPROJ2FFMPEG_ENCODER,
    SECRET_KEY,
    SUBMISSION_TEXT_LOG_FILE,
    WATCH_FOLDER_INPUT,
    WATCH_FOLDER_OUTPUT,
    resolve_ecproj_to_prproj_script,
)
from prproj_engine import probe_ffmpeg, resolve_script

app = Flask(__name__)

# --- En-têtes de sécurité (CSP) ---
# Aucune ressource externe : les polices sont fournies par la pile système, les styles et
# scripts sont servis depuis /static, et le jeton CSRF passe par <meta name="csrf-token">.
# `base-uri`, `form-action` et `object-src` limitent les injections de base, les formulaires
# sortants et les plugins. `style-src 'self'` reste possible car le JS ne mute plus de style inline.
_CSP_HEADER = (
    "default-src 'self'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "object-src 'none'; "
    "style-src 'self'; "
    "font-src 'self'; "
    "script-src 'self'; "
    "connect-src 'self'; "
    "img-src 'self' data:"
)


@app.after_request
def _set_security_headers(response):
    """Applique la Content-Security-Policy et les en-têtes de sécurité de base à toutes les réponses."""
    response.headers.setdefault('Content-Security-Policy', _CSP_HEADER)
    response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    response.headers.setdefault('Referrer-Policy', 'no-referrer')
    response.headers.setdefault('X-Frame-Options', 'DENY')
    # Une page HTML mise en cache contiendrait un jeton CSRF périmé (session tournée, déconnexion…)
    if response.mimetype == 'text/html':
        response.headers.setdefault('Cache-Control', 'no-store')
    return response


def _is_loopback() -> bool:
    """Vrai si le serveur écoute uniquement sur une interface locale (127.0.0.1, ::1)."""
    return FLASK_HOST in ('127.0.0.1', 'localhost', '::1')


if SECRET_KEY:
    app.secret_key = SECRET_KEY
else:
    app.secret_key = secrets.token_hex(32)

app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE='Lax',
    SESSION_COOKIE_SECURE=not _is_loopback(),
    SESSION_COOKIE_MAX_AGE=timedelta(hours=8),
    PERMANENT_SESSION_LIFETIME=timedelta(hours=8),
    TEMPLATES_AUTO_RELOAD=True,
)


@app.url_defaults
def _add_static_cache_buster(endpoint, values):
    """Ajoute ?v=<mtime> aux URLs /static pour garder HTML, CSS et JS synchronisés."""
    if endpoint == 'static' and 'filename' in values:
        static_path = Path(app.static_folder or 'static') / values['filename']
        try:
            values.setdefault('v', int(static_path.stat().st_mtime))
        except OSError:
            pass

# Configuration
SCRIPT_PATH = Path(__file__).parent / "submit_to_watchfolder.py"
# L'UI affiche le journal texte lisible (le CSV reste le registre structuré)
LOG_FILE = SUBMISSION_TEXT_LOG_FILE

# Vérification que le fichier .env est bien configuré (secrets manquants)
_ENV_FILE = Path(__file__).parent / ".env"
if not _ENV_FILE.exists():
    print("AVERTISSEMENT: Fichier .env introuvable à la racine du projet. "
          "Les valeurs par défaut de config.py seront utilisées (défauts non sécurisés).")
elif not SECRET_KEY or not API_PASSWORD:
    print("AVERTISSEMENT: SECRET_KEY ou API_PASSWORD absent(e) du fichier .env. "
          "Un secret/mot de passe temporaire sera généré pour cette session.")

# Gestion du mot de passe de l'API (génération d'un mot de passe fort si non configuré)
current_api_password = API_PASSWORD
if not current_api_password:
    current_api_password = secrets.token_hex(8)  # 16 caractères hexadécimaux


# Pub/Sub Publisher pour les logs SSE
class LogPublisher:
    """Gère un système Pub/Sub thread-safe pour diffuser les logs à de multiples clients SSE avec protection mémoire"""

    def __init__(self):
        self.listeners = []
        self.lock = threading.Lock()

    def listen(self):
        with self.lock:
            # Limiter le nombre de clients simultanés à 50
            if len(self.listeners) >= 50:
                raise RuntimeError("Nombre maximum de connexions SSE actives atteint (50)")
            # Limite de taille de queue de 500 pour protéger la mémoire
            q = queue.Queue(maxsize=500)
            self.listeners.append(q)
        return q

    def announce(self, message):
        with self.lock:
            # Travailler sur une copie pour éviter les effets de bord
            for q in list(self.listeners):
                try:
                    q.put_nowait(message)
                except queue.Full:
                    # En cas de file d'attente pleine (client très lent),
                    # on retire le message le plus ancien (tête de file) pour insérer le nouveau.
                    try:
                        q.get_nowait()
                        q.put_nowait(message)
                    except Exception:
                        pass

    def remove(self, q):
        with self.lock:
            if q in self.listeners:
                self.listeners.remove(q)

    def clear_all(self):
        with self.lock:
            for q in self.listeners:
                while not q.empty():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        break


publisher = LogPublisher()

script_running = False
convert_running = False
current_process = None
current_script_kind = None
process_lock = threading.Lock()

monitor_thread = None
encoder_thread = None

_SCRIPT_LABELS = {
    'submit': {
        'success': 'Script terminé avec succès',
        'error': 'Script terminé avec erreur',
        'stopped': 'Script de soumission arrêté proprement par l\'utilisateur',
        'killed': 'Script arrêté de force (kill)',
    },
    'convert': {
        'success': 'Conversion .ecproj → .prproj terminée avec succès',
        'error': 'Conversion .ecproj → .prproj terminée avec erreur',
        'stopped': 'Conversion .ecproj → .prproj arrêtée proprement par l\'utilisateur',
        'killed': 'Conversion .ecproj → .prproj arrêtée de force (kill)',
    },
}


def _conflict_message_unlocked(target_kind: str) -> str | None:
    """Retourne un message d'erreur si un script incompatible est déjà actif (appel sous process_lock)."""
    if script_running:
        if target_kind == 'submit':
            return 'Le script est déjà en cours d\'exécution'
        return 'Une soumission est déjà en cours : attendez sa fin avant de convertir les .ecproj'
    if convert_running:
        if target_kind == 'convert':
            return 'La conversion .ecproj → .prproj est déjà en cours'
        return 'Une conversion .ecproj → .prproj est en cours : attendez sa fin avant de soumettre'
    return None


def monitor_process_output(process, kind: str = 'submit'):
    """Lit la sortie d'un script (soumission ou conversion) en temps réel et attend sa fin."""
    global script_running, convert_running, current_process, current_script_kind
    labels = _SCRIPT_LABELS.get(kind, _SCRIPT_LABELS['submit'])
    try:
        # Lire la sortie en temps réel (binaire -> décodage UTF-8, les erreurs sont remplacées)
        for raw in iter(process.stdout.readline, b''):
            if raw:
                decoded = raw.decode('utf-8', errors='replace').strip()
                if decoded:
                    publisher.announce(decoded)

        process.wait()

        if process.returncode == 0:
            publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ✓ {labels['success']}")
        else:
            publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ✗ {labels['error']} (code: {process.returncode})")

    except Exception as e:
        publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ERREUR lors du monitoring: {str(e)}")
    finally:
        try:
            if process.stdout is not None:
                process.stdout.close()
        except Exception:
            pass
        with process_lock:
            # Réinitialiser seulement si le processus en cours d'affichage est toujours celui-ci
            if current_process == process:
                script_running = False
                convert_running = False
                current_process = None
                current_script_kind = None


def _spawn_foreground_process_unlocked(
    kind: str,
    cmd: list[str],
    start_message: str,
    cwd: Path | None = None,
    unbuffered: bool = False,
) -> tuple[bool, str | None, int]:
    """Lance un script en sous-processus et son thread de suivi (appel sous process_lock)."""
    global script_running, convert_running, current_process, current_script_kind

    publisher.announce(start_message)

    popen_kwargs: dict = {
        'stdout': subprocess.PIPE,
        'stderr': subprocess.STDOUT,
        'text': False,  # lire en binaire
        'bufsize': 0,
    }
    if cwd is not None:
        popen_kwargs['cwd'] = str(cwd)
    if unbuffered:
        env = os.environ.copy()
        env['PYTHONUNBUFFERED'] = '1'
        popen_kwargs['env'] = env

    try:
        proc = subprocess.Popen(cmd, **popen_kwargs)
        current_process = proc
        current_script_kind = kind
        script_running = (kind == 'submit')
        convert_running = (kind == 'convert')
    except Exception as e:
        current_process = None
        current_script_kind = None
        script_running = False
        convert_running = False
        publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ERREUR: Impossible de lancer le processus : {str(e)}")
        return False, f'Erreur lors du lancement du processus : {str(e)}', 500

    try:
        thread = threading.Thread(target=monitor_process_output, args=(proc, kind), daemon=True)
        thread.start()
    except Exception as e:
        publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ERREUR: Impossible de démarrer le thread de suivi : {str(e)}")
        try:
            proc.kill()
            proc.wait(timeout=2)
        except Exception:
            pass
        current_process = None
        current_script_kind = None
        script_running = False
        convert_running = False
        return False, f'Erreur lors du lancement du thread de suivi : {str(e)}', 500

    return True, None, 200


# --- Sécurité : rate-limiting du login (anti-bruteforce) ---
LOGIN_ATTEMPT_WINDOW_SECONDS = 300      # Fenêtre glissante de 5 minutes
LOGIN_MAX_ATTEMPTS = 5                  # Maximum de tentatives échouées dans la fenêtre
LOGIN_FAILED_DELAY_SECONDS = 0.5        # Délai constant imposé sur tout échec (uniformise le temps de réponse)
LOGIN_BLOCK_DURATION_SECONDS = 300      # Durée de blocage après dépassement du maximum

_login_failures = {}                    # ip -> {"count": int, "first_ts": float, "blocked_until": float}
_login_failures_lock = threading.Lock()
# Plafond mémoire du rate-limiter : au-delà, les IP les plus anciennes sont évincées (FIFO).
MAX_TRACKED_LOGIN_IPS = 4096


def _prune_login_failures_unlocked(now: float) -> None:
    """Purge les entrées expirées puis borne le dictionnaire (appel sous _login_failures_lock)."""
    expired = []
    for ip, data in _login_failures.items():
        blocked_until = data.get("blocked_until")
        if blocked_until:
            if now >= blocked_until:
                expired.append(ip)
        elif now - data.get("first_ts", now) > LOGIN_ATTEMPT_WINDOW_SECONDS:
            expired.append(ip)
    for ip in expired:
        del _login_failures[ip]
    while len(_login_failures) >= MAX_TRACKED_LOGIN_IPS:
        oldest_ip = next(iter(_login_failures))
        del _login_failures[oldest_ip]


def _is_login_blocked(client_ip: str) -> bool:
    """Vrai si l'IP dépasse le nombre de tentatives autorisées dans la fenêtre glissante."""
    with _login_failures_lock:
        now = time.time()
        entry = _login_failures.get(client_ip)
        if not entry:
            return False
        blocked_until = entry.get("blocked_until")
        if blocked_until:
            if now < blocked_until:
                return True
            del _login_failures[client_ip]
            return False
        if now - entry["first_ts"] > LOGIN_ATTEMPT_WINDOW_SECONDS:
            del _login_failures[client_ip]
            return False
        return entry["count"] >= LOGIN_MAX_ATTEMPTS


def _record_login_failure(client_ip: str):
    with _login_failures_lock:
        now = time.time()
        if len(_login_failures) >= MAX_TRACKED_LOGIN_IPS:
            _prune_login_failures_unlocked(now)
        entry = _login_failures.get(client_ip)
        if not entry or now - entry["first_ts"] > LOGIN_ATTEMPT_WINDOW_SECONDS:
            entry = {"count": 0, "first_ts": now, "blocked_until": None}
            _login_failures[client_ip] = entry
        entry["count"] += 1
        if entry["count"] >= LOGIN_MAX_ATTEMPTS:
            entry["blocked_until"] = now + LOGIN_BLOCK_DURATION_SECONDS


def _clear_login_failures(client_ip: str):
    with _login_failures_lock:
        _login_failures.pop(client_ip, None)


# --- Protection CSRF par jeton de session ---
def _generate_csrf_token() -> str:
    if '_csrf_token' not in session:
        session['_csrf_token'] = secrets.token_hex(32)
    return session['_csrf_token']


def _validate_csrf_token(token):
    """Compare le jeton reçu avec celui de la session en temps constant (anti-timing)."""
    expected = session.get('_csrf_token', '')
    return bool(token) and bool(expected) and hmac.compare_digest(str(token), expected)


def csrf_protect(f):
    """Exige un jeton CSRF valide sur les requêtes mutatives (POST, PUT, PATCH, DELETE)."""

    @wraps(f)
    def decorated(*args, **kwargs):
        if request.method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            if not _validate_csrf_token(request.headers.get('X-CSRF-Token', '')):
                return jsonify({'error': 'Jeton CSRF invalide ou manquant'}), 403
        return f(*args, **kwargs)

    return decorated


# --- Décorateur pour l'Authentification par Session ---
def requires_auth(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get('logged_in'):
            # Si c'est une requête API (commençant par /api/), on renvoie une erreur JSON 401
            if request.path.startswith('/api/'):
                return jsonify({'error': 'Unauthorized', 'message': 'Veuillez vous connecter'}), 401
            # Sinon, on redirige vers la page de connexion
            return redirect(url_for('login_route'))
        return f(*args, **kwargs)

    return decorated


@app.route('/login', methods=['GET', 'POST'])
def login_route():
    """Page de connexion"""
    if session.get('logged_in'):
        return redirect(url_for('index'))

    if request.method == 'POST':
        client_ip = request.remote_addr or 'inconnu'

        if _is_login_blocked(client_ip):
            return render_template('login.html', error="Trop de tentatives échouées. Réessayez dans quelques minutes.",
                                   csrf_token=_generate_csrf_token()), 429

        username = request.form.get('username')
        password = request.form.get('password')

        # Vérification du jeton CSRF (POST /login est mutatif)
        if not _validate_csrf_token(request.form.get('csrf_token', '')):
            return render_template('login.html', error="Jeton de sécurité invalide. Rechargez la page et réessayez.",
                                   csrf_token=_generate_csrf_token()), 403

        user_ok = hmac.compare_digest(
            (username or '').encode('utf-8'), str(API_USER).encode('utf-8'))
        pass_ok = hmac.compare_digest(
            (password or '').encode('utf-8'), str(current_api_password).encode('utf-8'))
        if user_ok and pass_ok:
            _clear_login_failures(client_ip)
            session.clear()  # Rotation de session : invalide toute session antérieure (anti-session-fixation)
            session['logged_in'] = True
            session.permanent = True
            session['_csrf_token'] = secrets.token_hex(32)
            return redirect(url_for('index'))
        else:
            # Délai constant sur échec : uniformise le temps de réponse (anti-énumération)
            time.sleep(LOGIN_FAILED_DELAY_SECONDS)
            _record_login_failure(client_ip)
            # La page est réaffichée avec un nouveau jeton CSRF : sans cela, le champ caché serait vide
            # et toute nouvelle tentative échouerait en 403 jusqu'à un rechargement manuel.
            return render_template('login.html',
                                   error="Identifiants invalides (voir API_USER et API_PASSWORD dans le fichier .env)",
                                   csrf_token=_generate_csrf_token()), 401

    return render_template('login.html', error=None, csrf_token=_generate_csrf_token())


@app.route('/logout', methods=['GET', 'POST'])
def logout_route():
    """Déconnexion (POST protégé par CSRF ; GET refusé depuis un site tiers)."""
    if request.method == 'POST':
        token = request.headers.get('X-CSRF-Token', '') or request.form.get('csrf_token', '')
        if not _validate_csrf_token(token):
            return jsonify({'error': 'Jeton CSRF invalide ou manquant'}), 403
    elif request.headers.get('Sec-Fetch-Site') == 'cross-site':
        # Une balise <img src="…/logout"> ne doit pas pouvoir déconnecter l'utilisateur.
        return jsonify({'error': 'Déconnexion cross-site refusée'}), 403
    session.clear()
    return redirect(url_for('login_route'))


@app.route('/')
@requires_auth
def index():
    """Page principale"""
    return render_template('index.html', csrf_token=_generate_csrf_token())


@app.route('/api/health')
def health_check():
    """Route de santé accessible uniquement depuis localhost, hors proxy inverse non authentifié."""
    client_ip = request.remote_addr
    if client_ip not in ('127.0.0.1', '::1', 'localhost'):
        return jsonify({'error': 'Access restricted to localhost'}), 403
    proxy_headers = ('X-Forwarded-For', 'X-Real-IP', 'Forwarded')
    if any(request.headers.get(name) for name in proxy_headers) and not session.get('logged_in'):
        # Derrière un proxy local, remote_addr vaut toujours 127.0.0.1 : sans cette
        # vérification, toute requête externe relayée contournerait la restriction.
        return jsonify({'error': 'Access via proxy refused without authentication'}), 403
    return jsonify({'status': 'ok'}), 200


@app.route('/api/status')
@requires_auth
def get_status():
    """Retourne le statut actuel : soumission, moniteur et encodeur."""
    monitor_active = False
    try:
        if monitor_thread is not None:
            monitor_active = monitor_thread.is_alive()
    except NameError:
        monitor_active = False

    encoder_alive = False
    try:
        if encoder_thread is not None:
            encoder_alive = encoder_thread.is_alive()
    except NameError:
        encoder_alive = False

    encoder_state = encoder_worker.snapshot()
    encoder_state['running'] = encoder_alive

    # File d'attente observée en lecture seule : elle inclut les projets soumis pendant
    # l'encodage courant, que la boucle du worker ne voit qu'à la fin de ce job.
    queue = encoder_worker.queue_snapshot()
    encoder_state['queue'] = queue
    encoder_state['queue_pending'] = len(queue)

    batch = dict(encoder_state.get('batch') or {})
    completed = int(batch.get('completed') or 0)
    total = int(batch.get('total') or 0)
    current_active = bool(encoder_state.get('current_job'))
    if current_active:
        total = max(total, completed + 1 + len(queue))
    elif queue:
        total = max(total, completed + len(queue))
    batch['completed'] = min(completed, total)
    batch['total'] = total
    batch['active'] = bool(batch.get('active') or current_active or queue)
    encoder_state['batch'] = batch

    with process_lock:
        running = script_running
        converting = convert_running

    return jsonify({
        'running': running,
        'converting': converting,
        'converter_available': resolve_ecproj_to_prproj_script() is not None,
        'monitor_running': monitor_active,
        'encoder': encoder_state
    })


@app.route('/api/convert', methods=['POST'])
@requires_auth
@csrf_protect
def convert_projects():
    """Lance la conversion des projets EffectCraft (.ecproj -> .prproj) en mode sans interface."""
    script_path = resolve_ecproj_to_prproj_script()
    if script_path is None:
        msg = ("Script ecproj_to_prproj.py introuvable. "
               "Vérifiez ECPROJ_TO_PRPROJ_SCRIPT dans le fichier .env.")
        publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] ERREUR: {msg}")
        return jsonify({'success': False, 'message': msg}), 404

    cmd = [ECPROJ_TO_PRPROJ_PYTHON, "-u", str(script_path), "--no-gui"]

    with process_lock:
        conflict = _conflict_message_unlocked('convert')
        if conflict:
            return jsonify({'success': False, 'message': conflict}), 400

        ok, err_msg, status_code = _spawn_foreground_process_unlocked(
            'convert',
            cmd,
            f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] Démarrage de la conversion .ecproj → .prproj : {' '.join(cmd)}",
            cwd=script_path.parent,
            unbuffered=True,
        )
        if not ok:
            return jsonify({'success': False, 'message': err_msg}), status_code

    return jsonify({'success': True, 'message': 'Conversion .ecproj → .prproj démarrée'})


@app.route('/api/start', methods=['POST'])
@requires_auth
@csrf_protect
def start_script():
    """Démarre le script de soumission et réactive l'encodeur, de manière atomique sous verrou"""
    with process_lock:
        conflict = _conflict_message_unlocked('submit')
        if conflict:
            return jsonify({'success': False, 'message': conflict}), 400

        data = request.json or {}

        # Validation stricte des types de paramètres
        def validate_bool(val, field_name):
            if not isinstance(val, bool):
                raise ValueError(f"Le champ '{field_name}' doit être un booléen.")
            return val

        try:
            force = validate_bool(data.get('force', False), 'force')
            clean_source_archive = validate_bool(data.get('clean_source_archive', False), 'clean_source_archive')
            clean_outputs = validate_bool(data.get('clean_outputs', False), 'clean_outputs')
        except ValueError as ve:
            return jsonify({'success': False, 'message': str(ve)}), 400

        # Construire la commande
        cmd = [sys.executable, str(SCRIPT_PATH)]
        if force:
            cmd.append("--force")
        if clean_source_archive:
            cmd.append("--clean_source_archive")
        if clean_outputs:
            cmd.append("--clean_outputs")

        ok, err_msg, status_code = _spawn_foreground_process_unlocked(
            'submit',
            cmd,
            f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] Démarrage du script avec les options: {' '.join(cmd)}",
        )
        if not ok:
            return jsonify({'success': False, 'message': err_msg}), status_code

    # Reprise du traitement de la file d'attente de l'encodeur
    encoder_worker.resume()

    return jsonify({'success': True, 'message': 'Script démarré'})


@app.route('/api/stop', methods=['POST'])
@requires_auth
@csrf_protect
def stop_script():
    """Arrête le script en cours (soumission ou conversion) et met l'encodeur en pause (abandon du job en cours)"""
    global current_process, current_script_kind, script_running, convert_running

    # Lire la référence sous verrou, puis attendre la fin du processus HORS verrou :
    # wait(timeout=5) ne doit pas bloquer /api/status ni monitor_process_output.
    with process_lock:
        running = script_running or convert_running
        proc = current_process
        kind = current_script_kind

    labels = _SCRIPT_LABELS.get(kind or 'submit', _SCRIPT_LABELS['submit'])

    if running:
        if proc is None:
            # Le thread a été lancé mais le sous-processus n'a pas encore été créé (phase d'initialisation)
            publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] Script arrêté pendant la phase d'initialisation.")
        else:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                    publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {labels['stopped']}")
                except subprocess.TimeoutExpired:
                    publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] AVERTISSEMENT: Le script n'a pas répondu à terminate(). Forçage de l'arrêt (kill)...")
                    proc.kill()
                    proc.wait(timeout=2)
                    publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {labels['killed']}")
                with process_lock:
                    if current_process is proc:
                        current_process = None
                        current_script_kind = None
                        script_running = False
                        convert_running = False
            except Exception as e:
                return jsonify({'success': False, 'message': f'Erreur lors de l\'arrêt: {str(e)}'}), 500
    else:
        publisher.announce(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] Aucun script de soumission en cours : mise en pause de l'encodeur uniquement.")

    # Mise en pause de l'encodeur (abandon propre du job en cours d'encodage, s'il y en a un)
    aborted_job = encoder_worker.pause_and_abort()

    if aborted_job:
        return jsonify({'success': True, 'message': 'Soumission arrêtée et encodage du job en cours abandonné'})
    return jsonify({'success': True, 'message': 'Soumission arrêtée, encodeur en pause'})


@app.route('/api/logs/stream')
@requires_auth
def stream_logs():
    """Stream des logs en temps réel via Server-Sent Events avec limitation de débit et protection mémoire"""
    try:
        q = publisher.listen()
    except RuntimeError as e:
        return jsonify({'error': str(e)}), 429

    def generate():
        try:
            while True:
                try:
                    # Attendre un nouveau message dans la queue
                    message = q.get(timeout=1)
                    yield f"data: {message}\n\n"
                except queue.Empty:
                    # Envoyer un heartbeat pour garder la connexion active
                    yield ": heartbeat\n\n"
        finally:
            # S'assurer que la queue est retirée quand le client se déconnecte
            publisher.remove(q)

    return Response(generate(), mimetype='text/event-stream')


@app.route('/api/logs/history')
@requires_auth
def get_log_history():
    """Retourne l'historique des logs depuis le fichier"""
    if not LOG_FILE.exists():
        return jsonify({'logs': []})

    try:
        with open(LOG_FILE, 'r', encoding='utf-8', errors='replace') as f:
            lines = [line.strip() for line in f.readlines()]
            # Retourner les 100 dernières lignes
            return jsonify({'logs': lines[-100:], 'encoding_used': 'utf-8'})
    except Exception as e:
        return jsonify({'error': f'Erreur lors de la lecture du fichier: {str(e)}'}), 500


@app.route('/api/logs/clear', methods=['POST'])
@requires_auth
@csrf_protect
def clear_logs():
    """Vide l'affichage des logs (ne supprime pas le fichier)"""
    # Vider toutes les queues actives
    publisher.clear_all()

    return jsonify({'success': True, 'message': 'Logs effacés de l\'affichage'})


def _log_boot_configuration():
    """
    Journalise la configuration effective et l'état de l'environnement d'encodage.
    Passe par le journal de l'encodeur (fichier + SSE), pour que l'information reste consultable
    même si aucun client n'était connecté au démarrage.
    """
    def announce(message: str):
        encoder_worker.log_encoder_message(message)

    announce("--- Configuration ---")
    announce(f"Scan: '{BASE_SCAN_FOLDER}' (mot-clé '{FOLDER_KEYWORD}', extensions {', '.join(INPUT_EXTENSIONS)})")
    announce(f"Watch folders: entrée '{WATCH_FOLDER_INPUT}' · sortie '{WATCH_FOLDER_OUTPUT}'")
    announce(f"Sortie: '{OUTPUT_FILENAME_FORMAT}{OUTPUT_EXTENSION}' · base '{JOBS_DB_FILE}' · logs '{LOGS_DIRECTORY}'")
    announce(f"Encodage: prproj2ffmpeg · H.264 {PRPROJ2FFMPEG_BITRATE} CBR · encodeur '{PRPROJ2FFMPEG_ENCODER}' (ffmpeg/NVENC)")

    converter_path = resolve_ecproj_to_prproj_script()
    if converter_path is None:
        announce("AVERTISSEMENT: script 'ecproj_to_prproj.py' introuvable — "
                 "la conversion .ecproj → .prproj depuis l'UI est indisponible "
                 "(vérifiez ECPROJ_TO_PRPROJ_SCRIPT dans le fichier .env).")
    else:
        announce(f"Conversion .ecproj → .prproj: '{converter_path}'")

    script_path = resolve_script()
    if script_path is None:
        announce("ERREUR: script 'prproj2ffmpeg.py' introuvable — aucun encodage ne peut démarrer. "
                 "Vérifiez PRPROJ2FFMPEG_SCRIPT dans le fichier .env.")
        return
    announce(f"Script d'encodage: '{script_path}'")

    probe = probe_ffmpeg()
    if not probe.ready:
        announce("AVERTISSEMENT: ffmpeg/ffprobe introuvable(s) dans le PATH — prproj2ffmpeg ne pourra pas encoder.")
        return
    announce(f"Environnement ffmpeg: {probe.describe()}")
    if not probe.has_nvenc:
        announce("AVERTISSEMENT: encodeur h264_nvenc absent — repli logiciel libx264 (plus lent).")


if __name__ == '__main__':
    print("=" * 60)
    print("Application Flask - Submit to Watchfolder (prproj2ffmpeg)")
    print("=" * 60)
    print(f"Script cible: {SCRIPT_PATH}")
    print(f"Fichier log: {LOG_FILE}")
    print(f"Démarrage du serveur sur http://{FLASK_HOST}:{FLASK_PORT}")
    print("=" * 60)

    is_loopback = FLASK_HOST in ('127.0.0.1', 'localhost', '::1')
    if FLASK_DEBUG and not is_loopback:
        print("\n" + "!" * 80)
        print(" ERREUR CRITIQUE DE SÉCURITÉ :")
        print(f" Le mode DEBUG de Flask est activé sur une interface externe : {FLASK_HOST}")
        print(" Le débogueur Werkzeug permet l'exécution de code à distance (RCE).")
        print(" Démarrage refusé pour des raisons de sécurité.")
        print("!" * 80 + "\n")
        sys.exit(1)

    if not is_loopback:
        print("\n" + "!" * 80)
        print(" AVERTISSEMENT DE SÉCURITÉ :")
        print(f" Le serveur écoute sur une interface externe : {FLASK_HOST}")
        print(" Les identifiants de session transiteraient en clair (HTTP).")
        print(" Il est FORTEMENT RECOMMANDÉ d'utiliser un proxy inverse (Nginx, etc.)")
        print(" avec HTTPS (TLS) pour sécuriser l'accès depuis le réseau externe.")
        print("!" * 80 + "\n")

    if not API_PASSWORD:
        print("\n" + "*" * 80)
        print(" ATTENTION : Aucun mot de passe n'est configuré dans le fichier .env (API_PASSWORD)")
        print(" Un mot de passe temporaire fort a été généré pour cette session :")
        print(f" Nom d'utilisateur : {API_USER}")
        print(f" Mot de passe      : {current_api_password}")
        print(" Pour utiliser un mot de passe persistant, veuillez configurer API_PASSWORD dans le .env")
        print("*" * 80 + "\n")

    # Callbacks de logs vers l'UI (SSE)
    monitor_exports_and_move.log_callback = publisher.announce
    encoder_worker.log_callback = publisher.announce

    # Configuration effective + vérification de l'environnement d'encodage
    _log_boot_configuration()

    # --- Démarrage de l'encodeur (thread daemon) ---
    encoder_stop_event = threading.Event()
    encoder_thread = threading.Thread(
        target=encoder_worker.start_encoder,
        args=(encoder_stop_event,),
        daemon=True,
        name="prproj-encoder",
    )
    encoder_thread.start()

    # --- Démarrage du moniteur d'exports (thread daemon) ---
    monitor_stop_event = threading.Event()
    monitor_thread = threading.Thread(
        target=monitor_exports_and_move.start_monitor,
        args=(monitor_stop_event,),
        daemon=True,
        name="export-monitor",
    )
    monitor_thread.start()

    @atexit.register
    def stop_background_threads():
        print("Arrêt de la soumission, de l'encodeur et du moniteur d'exports...")
        # Le sous-processus actif (soumission ou conversion) doit être terminé explicitement :
        # sans cela, SIGTERM/atexit laisserait un orphelin écrire dans WATCH_IN, jobs.db ou les projets.
        global current_process, current_script_kind, script_running, convert_running
        with process_lock:
            proc = current_process
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=5)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except Exception:
                    pass
        with process_lock:
            if current_process is proc:
                current_process = None
                current_script_kind = None
                script_running = False
                convert_running = False

        encoder_worker.shutdown()
        encoder_stop_event.set()
        if encoder_thread is not None:
            encoder_thread.join(timeout=10)
        monitor_stop_event.set()
        if monitor_thread is not None:
            monitor_thread.join(timeout=5)

    def _install_signal_handlers():
        """SIGTERM (arrêt système / kill) : déclenche le même arrêt propre que Ctrl+C (via atexit)."""
        import signal

        def _handle_termination(signum, frame):
            raise SystemExit(0)

        try:
            signal.signal(signal.SIGTERM, _handle_termination)
        except (ValueError, OSError):
            # Hors thread principal : les gestionnaires de signaux n'y sont pas installables
            pass

    _install_signal_handlers()

    app.run(
        debug=FLASK_DEBUG,
        host=FLASK_HOST,
        port=FLASK_PORT,
        threaded=True,
        use_reloader=False
    )
