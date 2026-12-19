// Centralisation des sélecteurs DOM pour améliorer la performance et la maintenance
const DOM = {
    logContent: document.getElementById('logContent'),
    convertBtn: document.getElementById('convertBtn'),
    startBtn: document.getElementById('startBtn'),
    stopBtn: document.getElementById('stopBtn'),
    clearLogsBtn: document.getElementById('clearLogsBtn'),
    statusIndicator: document.getElementById('statusIndicator'),
    statusText: document.getElementById('statusText'),
    logCount: document.getElementById('logCount'),
    themeSwitch: document.getElementById('themeSwitch'),
    themeLabel: document.getElementById('themeLabel'),
    scrollToBottomBtn: document.getElementById('scrollToBottomBtn'),
    offlineBadge: document.getElementById('offlineBadge'),
    submissionStatusCard: document.getElementById('submissionStatusCard'),
    monitorStatusCard: document.getElementById('monitorStatusCard'),
    encoderStatusCard: document.getElementById('encoderStatusCard'),
    monitorStatusIndicator: document.getElementById('monitorStatusIndicator'),
    monitorStatusText: document.getElementById('monitorStatusText'),
    encoderStatusIndicator: document.getElementById('encoderStatusIndicator'),
    encoderStatusText: document.getElementById('encoderStatusText'),
    encoderEngineInfo: document.getElementById('encoderEngineInfo'),
    forceOverwrite: document.getElementById('forceOverwrite'),
    cleanArchive: document.getElementById('cleanArchive'),
    cleanOutput: document.getElementById('cleanOutput'),
    speechToggle: document.getElementById('speechToggle'),
    confirmDialog: document.getElementById('confirmDialog'),
    confirmDialogMessage: document.getElementById('confirmDialogMessage'),
    confirmDialogConfirm: document.getElementById('confirmDialogConfirm'),
    encodingSummary: document.getElementById('encodingSummary'),
    encodingEmpty: document.getElementById('encodingEmpty'),
    encodingEmptyText: document.getElementById('encodingEmptyText'),
    encodingEmptyHint: document.getElementById('encodingEmptyHint'),
    encodingContent: document.getElementById('encodingContent'),
    globalProgressBar: document.getElementById('globalProgressBar'),
    globalProgressText: document.getElementById('globalProgressText'),
    currentEncoding: document.getElementById('currentEncoding'),
    currentEncodingName: document.getElementById('currentEncodingName'),
    currentEncodingAssist: document.getElementById('currentEncodingAssist'),
    currentEncodingMeta: document.getElementById('currentEncodingMeta'),
    currentEncodingPercent: document.getElementById('currentEncodingPercent'),
    currentProgressBar: document.getElementById('currentProgressBar'),
    currentEncodingElapsed: document.getElementById('currentEncodingElapsed'),
    currentEncodingEta: document.getElementById('currentEncodingEta'),
    currentEncodingSpeed: document.getElementById('currentEncodingSpeed'),
    currentEncodingSize: document.getElementById('currentEncodingSize'),
    encodingQueueBlock: document.getElementById('encodingQueueBlock'),
    encodingQueueCount: document.getElementById('encodingQueueCount'),
    encodingQueueList: document.getElementById('encodingQueueList')
};

// Variables d'état globales
let logLines = 0;
let eventSource = null;
let statusTimeoutId = null;
let sseRetryTimeoutId = null;
let sseRetryDelayMs = 5000;
let failedRequests = 0;
let isOffline = false;
let isActionPending = false; // Verrou pour éviter le double-clic
let isAuthenticated = true; // Passe à false après un 401 : stoppe le polling et le SSE (F6/F7)
let isCheckingStatus = false;
let statusRefreshQueued = false;
let lastQueueKey = ''; // Évite de reconstruire la file d'attente à chaque sondage

// Jeton CSRF injecté par le serveur via la balise <meta> (F3 : plus de script inline)
const csrfMeta = document.querySelector('meta[name="csrf-token"]');
const csrfToken = csrfMeta ? csrfMeta.content : '';

// Constantes de configuration
const MAX_LOG_LINES = 500; // Limite du DOM pour éviter la saturation
const STATUS_POLL_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 8000;
const SSE_RETRY_INITIAL_MS = 5000;
const SSE_RETRY_MAX_MS = 30000;
const OFFLINE_THRESHOLD = 3; // Échecs consécutifs avant de passer hors-ligne
const STATUS_TEXT_CLASSES = [
    'status-text--ok',
    'status-text--warning',
    'status-text--danger',
    'status-text--muted'
];
const STATUS_CARD_CLASSES = [
    'status-card--ok',
    'status-card--running',
    'status-card--warning',
    'status-card--danger',
    'status-card--offline'
];
const AVATAR_BADGE_CLASSES = [
    'avatar-badge--primary',
    'avatar-badge--success',
    'avatar-badge--info',
    'avatar-badge--warning',
    'avatar-badge--danger',
    'avatar-badge--secondary'
];
const STATUS_TO_AVATAR_CLASS = {
    ok: 'avatar-badge--success',
    running: 'avatar-badge--primary',
    warning: 'avatar-badge--warning',
    danger: 'avatar-badge--danger',
    offline: 'avatar-badge--secondary'
};
const ENCODING_SUMMARY_CLASSES = [
    'encoding-summary--ok',
    'encoding-summary--warning',
    'encoding-summary--danger',
    'encoding-summary--muted'
];
const NUMBER_FORMAT = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
const SPEED_FORMAT = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 });
const BYTE_FORMAT = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

// Formate la date/heure locale de façon stable et française (recommandation audit R11)
function nowFr() {
    return new Date().toLocaleString('fr-FR');
}

// Normalise une ligne de log brute (F1 : anti log-injection / spoofing visuel)
// - remplace les retours chariot (\r) qui écrasent l'affichage des terminaux
// - coupe les lignes excessivement longues pour protéger le DOM
function normalizeLogLine(line) {
    let text = String(line).replace(/\r/g, ' ').replace(/\n/g, ' ');
    if (text.length > 2000) {
        text = text.slice(0, 2000) + '…';
    }
    return text;
}

// Protection des accès localStorage (SEC-F01) : navigation restreinte, mode privé ou quota plein.
function safeGetStorage(key) {
    try {
        return window.localStorage.getItem(key);
    } catch (error) {
        return null;
    }
}

function safeSetStorage(key, value) {
    try {
        window.localStorage.setItem(key, String(value));
    } catch (error) {
        // Stockage désactivé ou plein : dégradation gracieuse, l'application reste utilisable.
    }
}

// Applique un état visuel à un texte de statut sans style inline (SEC-F02 / A11Y-F01).
function setStatusText(element, text, tone) {
    if (!element) return;
    element.textContent = text;
    element.classList.remove(...STATUS_TEXT_CLASSES);
    if (tone) {
        element.classList.add(`status-text--${tone}`);
    }
}

// Applique la classe exacte d'une pastille d'état (UX-F01).
function setStatusIndicator(element, state) {
    if (!element) return;
    element.className = state ? `status-indicator ${state}` : 'status-indicator';
}

// Synchronise la couleur d'accent d'une carte KPI de statut sans style inline.
function setStatusCardState(cardElement, state) {
    if (!cardElement) return;
    cardElement.classList.remove(...STATUS_CARD_CLASSES);
    if (state) {
        cardElement.classList.add(`status-card--${state}`);
    }
    const avatar = cardElement.querySelector('.avatar-badge');
    if (avatar) {
        avatar.classList.remove(...AVATAR_BADGE_CLASSES);
        avatar.classList.add(STATUS_TO_AVATAR_CLASS[state] || 'avatar-badge--primary');
    }
}

// Synchronise les états visuels des cartes d'options Vuexy (.custom-option).
function syncOptionCardsState() {
    [DOM.forceOverwrite, DOM.cleanArchive, DOM.cleanOutput].forEach((checkbox) => {
        if (!checkbox) return;
        const card = checkbox.closest('.custom-option');
        if (!card) return;
        card.classList.toggle('checked', checkbox.checked);
        card.classList.toggle('is-disabled', checkbox.disabled);
    });
}

// Active ou désactive les options de soumission (RES-F06).
function setOptionsDisabled(disabled) {
    [DOM.forceOverwrite, DOM.cleanArchive, DOM.cleanOutput].forEach((checkbox) => {
        if (checkbox) checkbox.disabled = disabled;
    });
    syncOptionCardsState();
}

// Stoppe le polling de statut, le flux SSE, le timer de reconnexion et la modale (F6/F7).
function stopBackgroundNetwork() {
    if (statusTimeoutId) {
        clearTimeout(statusTimeoutId);
        statusTimeoutId = null;
    }
    if (sseRetryTimeoutId) {
        clearTimeout(sseRetryTimeoutId);
        sseRetryTimeoutId = null;
    }
    sseRetryDelayMs = SSE_RETRY_INITIAL_MS;
    if (eventSource) {
        eventSource.close();
        eventSource = null;
    }
    if (DOM.confirmDialog && DOM.confirmDialog.open) {
        DOM.confirmDialog.close('cancel');
    }
    isOffline = false;
    failedRequests = 0;
    statusRefreshQueued = false;
    if (DOM.offlineBadge) DOM.offlineBadge.hidden = true;
    setOptionsDisabled(true);
}

// Fonction utilitaire pour exécuter des requêtes réseau de manière sécurisée (gestion robuste des erreurs)
async function safeFetchJson(url, options = {}) {
    // Ajout automatique du jeton CSRF aux requêtes mutatives
    const method = (options.method || 'GET').toUpperCase();
    const fetchOptions = Object.assign({}, options);
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && csrfToken) {
        fetchOptions.headers = Object.assign({}, fetchOptions.headers, { 'X-CSRF-Token': csrfToken });
    }

    // Timeout de requête (RES-F03) : une connexion figée ne doit pas bloquer le polling.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller
        ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        : null;
    const requestOptions = controller
        ? Object.assign({}, fetchOptions, { signal: controller.signal })
        : fetchOptions;

    try {
        let response;
        try {
            response = await fetch(url, requestOptions);
        } catch (networkError) {
            if (networkError && networkError.name === 'AbortError') {
                throw new Error('Délai de réponse dépassé (8 s)');
            }
            // F5 : message utilisateur plus précis en cas de panne réseau
            throw new Error('Serveur injoignable (réseau)');
        }

        if (response.status === 401) {
            // Session expirée : on stoppe polling + SSE avant la redirection
            // pour éviter les requêtes en boucle sur la page de connexion (F6/F7)
            isAuthenticated = false;
            stopBackgroundNetwork();
            window.location.href = '/login';
            return null;
        }
        if (response.status === 403) {
            throw new Error('Jeton de sécurité invalide (403). Rechargez la page.');
        }
        if (!response.ok) {
            // F5 : le backend renvoie {message} en français sur les erreurs 400/500
            let serverMessage = null;
            try {
                const body = await response.json();
                if (body && body.message) serverMessage = body.message;
            } catch (error) {
                // Corps non-JSON : on garde le message générique
            }
            throw new Error(serverMessage || `Erreur serveur (${response.status})`);
        }
        const contentType = response.headers.get('content-type');
        if (!contentType || !contentType.includes('application/json')) {
            throw new Error('Format de réponse invalide (non-JSON)');
        }
        try {
            return await response.json();
        } catch (error) {
            if (error && error.name === 'AbortError') {
                throw new Error('Délai de réponse dépassé (8 s)');
            }
            throw new Error('Réponse JSON invalide');
        }
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

// Construit une ligne de log normalisée et colorée.
function createLogLine(rawLine) {
    const logLine = document.createElement('div');
    logLine.className = 'log-line';

    const safeLine = normalizeLogLine(rawLine);
    const upperLine = safeLine.toUpperCase();
    const trimmedLine = safeLine.trimStart();
    const convertSummaryMatch = safeLine.match(/^\d+\s+projet\(s\)\s+converti\(s\),\s+(\d+)\s+échec\(s\)/i);
    const convertFailures = convertSummaryMatch ? Number(convertSummaryMatch[1]) : 0;
    const isConvertFailure = upperLine.trimStart().startsWith('ÉCHEC') || convertFailures > 0;
    const isConvertSuccess = Boolean(convertSummaryMatch && convertFailures === 0 && !/ignoré\(s\)/i.test(safeLine));
    const isConvertWarning = Boolean(convertSummaryMatch && convertFailures === 0 && /ignoré\(s\)/i.test(safeLine));

    if (upperLine.includes('ERREUR') || upperLine.includes('ERROR') || isConvertFailure || safeLine.includes('✗') || trimmedLine.startsWith('Racine introuvable :')) {
        logLine.classList.add('error');
    } else if (upperLine.includes('SUCCESS') || safeLine.includes('✓') || safeLine.includes('terminé avec succès') || /^OK\s{2,}/.test(safeLine) || isConvertSuccess) {
        logLine.classList.add('success');
    } else if (upperLine.includes('AVERTISSEMENT') || upperLine.includes('WARNING') || trimmedLine.startsWith('ignoré :') || isConvertWarning) {
        logLine.classList.add('warning');
    } else if (upperLine.includes('INFO') || upperLine.includes('DEBUG')) {
        logLine.classList.add('info');
    }

    logLine.textContent = safeLine;
    return logLine;
}

// Insère plusieurs lignes en un seul reflow (PERF-F01) et respecte le plafond DOM.
function addLogLines(lines) {
    if (!DOM.logContent || !Array.isArray(lines) || lines.length === 0) return;

    // Mesure AVANT toute mutation : sinon la hauteur des nouvelles lignes fausse le calcul.
    const isAtBottom = DOM.logContent.scrollHeight - DOM.logContent.clientHeight - DOM.logContent.scrollTop <= 80;

    const emptyState = DOM.logContent.querySelector('.empty-state');
    if (emptyState) emptyState.remove();

    const fragment = document.createDocumentFragment();
    lines.forEach((rawLine) => fragment.appendChild(createLogLine(rawLine)));
    DOM.logContent.appendChild(fragment);

    // Limiter à MAX_LOG_LINES lignes pour éviter la saturation du DOM
    while (DOM.logContent.children.length > MAX_LOG_LINES) {
        DOM.logContent.removeChild(DOM.logContent.firstElementChild);
    }

    logLines = DOM.logContent.children.length;
    updateLogCount();

    if (isAtBottom) {
        DOM.logContent.scrollTop = DOM.logContent.scrollHeight;
        if (DOM.scrollToBottomBtn) DOM.scrollToBottomBtn.hidden = true;
    } else if (DOM.scrollToBottomBtn) {
        DOM.scrollToBottomBtn.hidden = false;
    }
}

// Fonction historique conservée pour les appels unitaires.
function addLogLine(line) {
    addLogLines([line]);
}

// Met à jour le compteur de lignes affiché (PERF-F02).
function updateLogCount() {
    if (!DOM.logCount) return;
    if (logLines >= MAX_LOG_LINES) {
        DOM.logCount.textContent = `${MAX_LOG_LINES} lignes (max)`;
    } else {
        DOM.logCount.textContent = `${logLines} ligne${logLines > 1 ? 's' : ''}`;
    }
}

// Crée l'état vide sans innerHTML (SEC-F04).
function createEmptyState() {
    const emptyState = document.createElement('div');
    emptyState.className = 'empty-state';

    const icon = document.createElement('i');
    icon.className = 'ti tabler-terminal-2 empty-state-icon';
    icon.setAttribute('aria-hidden', 'true');

    const text = document.createElement('p');
    text.textContent = 'Aucun log pour le moment';

    emptyState.appendChild(icon);
    emptyState.appendChild(text);
    return emptyState;
}

// Vide l'affichage de la console locale. La confirmation est portée par clearLogsFull().
function clearConsole() {
    if (!DOM.logContent) return;
    DOM.logContent.textContent = '';
    DOM.logContent.appendChild(createEmptyState());
    DOM.logContent.scrollTop = 0;
    logLines = 0;
    updateLogCount();
    if (DOM.scrollToBottomBtn) DOM.scrollToBottomBtn.hidden = true;
}

// Effacement complet : confirmation non bloquante, affichage local + files SSE côté serveur.
async function clearLogsFull() {
    if (!isAuthenticated) return;

    const confirmed = await askConfirmation(
        'Effacer l’affichage et purger les files de logs du serveur ?',
        'Effacer les logs'
    );
    if (!confirmed || !isAuthenticated) return;

    clearConsole();
    try {
        const data = await safeFetchJson('/api/logs/clear', { method: 'POST' });
        if (!data) return;
        if (data.success) {
            addLogLine(`[${nowFr()}] 🗑️ Logs effacés de l'affichage et des files serveur.`);
        } else {
            addLogLine(`[${nowFr()}] ❌ ${data.message || 'Effacement serveur impossible'}`);
        }
    } catch (error) {
        addLogLine(`[${nowFr()}] ❌ Effacement serveur impossible: ${error.message}`);
    }
}

// Met à jour l'UI en fonction de l'état hors-ligne / en-ligne du serveur
function setOfflineStatus(offline) {
    const wasOffline = isOffline;
    isOffline = offline;

    if (DOM.offlineBadge) DOM.offlineBadge.hidden = !isOffline;

    if (isOffline) {
        setStatusIndicator(DOM.statusIndicator, 'offline');
        setStatusText(DOM.statusText, 'Serveur injoignable', 'muted');
        setStatusCardState(DOM.submissionStatusCard, 'offline');

        setStatusIndicator(DOM.monitorStatusIndicator, 'offline');
        setStatusText(DOM.monitorStatusText, 'Inconnu', 'muted');
        setStatusCardState(DOM.monitorStatusCard, 'offline');

        setStatusIndicator(DOM.encoderStatusIndicator, 'offline');
        setStatusText(DOM.encoderStatusText, 'Inconnu', 'muted');
        setStatusCardState(DOM.encoderStatusCard, 'offline');
        if (DOM.encoderStatusText) DOM.encoderStatusText.title = '';
        if (DOM.encoderEngineInfo) DOM.encoderEngineInfo.textContent = '';

        if (DOM.convertBtn) {
            DOM.convertBtn.disabled = true;
            DOM.convertBtn.classList.remove('btn-loading');
            DOM.convertBtn.setAttribute('aria-busy', 'false');
        }
        if (DOM.startBtn) {
            DOM.startBtn.disabled = true;
            DOM.startBtn.classList.remove('btn-loading');
        }
        if (DOM.stopBtn) {
            DOM.stopBtn.disabled = true;
            DOM.stopBtn.classList.remove('btn-loading');
        }
        setOptionsDisabled(true);
        renderEncodingUnavailable();
    } else if (wasOffline) {
        // Retour en ligne : conserver les logs accumulés et relancer le SSE si nécessaire.
        addLogLine(`[${nowFr()}] 🔄 Connexion rétablie.`);
        if (typeof EventSource !== 'undefined' &&
            (!eventSource || eventSource.readyState === EventSource.CLOSED)) {
            startLogStream();
        }
    }
}

// Fonction pour démarrer le stream de logs SSE avec backoff exponentiel (RES-F05).
function startLogStream() {
    if (!isAuthenticated || typeof EventSource === 'undefined') return;

    if (sseRetryTimeoutId) {
        clearTimeout(sseRetryTimeoutId);
        sseRetryTimeoutId = null;
    }
    if (eventSource) {
        eventSource.close();
    }

    try {
        eventSource = new EventSource('/api/logs/stream');
    } catch (error) {
        eventSource = null;
        console.error('Impossible de démarrer le flux SSE:', error);
        return;
    }

    eventSource.onopen = function() {
        sseRetryDelayMs = SSE_RETRY_INITIAL_MS;
    };

    eventSource.onmessage = function(event) {
        sseRetryDelayMs = SSE_RETRY_INITIAL_MS;
        if (event.data && event.data.trim()) {
            addLogLine(event.data);
        }
    };

    eventSource.onerror = function(error) {
        console.error('Erreur EventSource:', error);
        if (!isAuthenticated || !eventSource || eventSource.readyState !== EventSource.CLOSED) {
            return;
        }
        if (sseRetryTimeoutId) {
            clearTimeout(sseRetryTimeoutId);
            sseRetryTimeoutId = null;
        }
        const delay = sseRetryDelayMs;
        sseRetryDelayMs = Math.min(sseRetryDelayMs * 2, SSE_RETRY_MAX_MS);
        sseRetryTimeoutId = setTimeout(() => {
            sseRetryTimeoutId = null;
            // Vérifie que la session est toujours valide avant de relancer (F7)
            if (isAuthenticated) startLogStream();
        }, delay);
    };
}

// Gère l'activation et la désactivation des boutons en évitant les surcharges visuelles
function updateActionButtonsState(isSubmitting, isConverting = false, isEncoderBusy = false) {
    setOptionsDisabled(isActionPending || isSubmitting || isOffline);

    if (isActionPending || isOffline) return; // Ne pas écraser pendant une action réseau active

    if (DOM.convertBtn) {
        DOM.convertBtn.disabled = isSubmitting || isConverting;
        DOM.convertBtn.classList.toggle('btn-loading', isConverting);
        DOM.convertBtn.setAttribute('aria-busy', String(isConverting));
        DOM.convertBtn.title = isSubmitting
            ? 'Indisponible pendant la soumission en cours'
            : '';
    }
    if (DOM.startBtn) {
        DOM.startBtn.disabled = isSubmitting || isConverting;
        DOM.startBtn.classList.remove('btn-loading');
        DOM.startBtn.title = isConverting
            ? 'Conversion .ecproj → .prproj en cours'
            : '';
    }
    if (DOM.stopBtn) {
        DOM.stopBtn.disabled = !(isSubmitting || isEncoderBusy);
        DOM.stopBtn.classList.remove('btn-loading');
    }
}

// --- Suivi visuel des encodages ---

function setEncodingSummary(text, tone) {
    if (!DOM.encodingSummary) return;
    DOM.encodingSummary.textContent = text;
    DOM.encodingSummary.classList.remove(...ENCODING_SUMMARY_CLASSES);
    if (tone) DOM.encodingSummary.classList.add(`encoding-summary--${tone}`);
}

function clampPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.min(100, Math.max(0, value));
}

function formatPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return `${NUMBER_FORMAT.format(value)} %`;
}

function formatDuration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
    const total = Math.round(seconds);
    if (total < 60) return `${total} s`;
    const minutes = Math.floor(total / 60);
    const remainingSeconds = total % 60;
    if (minutes < 60) {
        return remainingSeconds ? `${minutes} min ${remainingSeconds} s` : `${minutes} min`;
    }
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    return remainingMinutes ? `${hours} h ${remainingMinutes} min` : `${hours} h`;
}

function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes >= 1_000_000_000) return `${BYTE_FORMAT.format(bytes / 1_000_000_000)} Go`;
    if (bytes >= 1_000_000) return `${BYTE_FORMAT.format(bytes / 1_000_000)} Mo`;
    if (bytes >= 1_000) return `${BYTE_FORMAT.format(bytes / 1_000)} ko`;
    return `${Math.round(bytes)} o`;
}

function formatSpeed(speed) {
    if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) return '—';
    return `×${SPEED_FORMAT.format(speed)}`;
}

function setProgressValue(element, percent, indeterminateLabel) {
    if (!element) return;
    const value = clampPercent(percent);
    if (value === null) {
        element.removeAttribute('value');
        element.classList.add('progress-bar--indeterminate');
        element.setAttribute('aria-valuetext', indeterminateLabel || 'Estimation indisponible');
    } else {
        element.value = value;
        element.classList.remove('progress-bar--indeterminate');
        element.setAttribute('aria-valuetext', formatPercent(value));
    }
}

function buildProjectMeta(project) {
    if (!project || typeof project !== 'object') return '';
    const parts = [];
    if (project.sequence_name) parts.push(String(project.sequence_name));
    if (typeof project.duration_sec === 'number' && project.duration_sec > 0) {
        parts.push(formatDuration(project.duration_sec));
    }
    if (typeof project.fps === 'number' && project.fps > 0) {
        parts.push(`${NUMBER_FORMAT.format(project.fps)} fps`);
    }
    if (Number.isInteger(project.width) && Number.isInteger(project.height)
        && project.width > 0 && project.height > 0) {
        parts.push(`${project.width} × ${project.height}`);
    }
    return parts.join(' · ');
}

function createAssistBadge() {
    const badge = document.createElement('span');
    badge.className = 'encoding-assist-badge';
    badge.textContent = 'assist';
    return badge;
}

function renderEncodingQueue(queue) {
    const list = DOM.encodingQueueList;
    if (!list) return;

    const key = queue.map((item) => `${item.job_id || ''}|${item.file_name || ''}`).join('||');
    if (key === lastQueueKey) return;
    lastQueueKey = key;

    list.textContent = '';
    const fragment = document.createDocumentFragment();
    queue.forEach((item, index) => {
        const entry = document.createElement('li');
        entry.className = 'encoding-queue-item';

        const position = document.createElement('span');
        position.className = 'encoding-queue-position';
        position.textContent = `${index + 1}.`;

        const info = document.createElement('div');
        info.className = 'encoding-queue-info';

        const nameRow = document.createElement('div');
        nameRow.className = 'encoding-queue-name-row';
        const name = document.createElement('span');
        name.className = 'encoding-queue-name';
        name.textContent = item.display_name || item.file_name || 'Projet inconnu';
        nameRow.appendChild(name);
        if (item.is_assist) nameRow.appendChild(createAssistBadge());

        const file = document.createElement('span');
        file.className = 'encoding-queue-file';
        file.textContent = item.file_name || '';
        if (!item.file_name) file.hidden = true;

        info.appendChild(nameRow);
        info.appendChild(file);
        entry.appendChild(position);
        entry.appendChild(info);
        fragment.appendChild(entry);
    });
    list.appendChild(fragment);
}

function renderEncodingUnavailable() {
    setEncodingSummary('État indisponible', 'muted');
    if (DOM.encodingEmpty) DOM.encodingEmpty.hidden = false;
    if (DOM.encodingEmptyText) DOM.encodingEmptyText.textContent = 'État indisponible';
    if (DOM.encodingEmptyHint) DOM.encodingEmptyHint.textContent = 'Le suivi reprendra automatiquement à la reconnexion.';
    if (DOM.encodingContent) DOM.encodingContent.hidden = true;
    lastQueueKey = '';
}

function renderEncodingPanel(encoder) {
    if (!DOM.encodingContent || !DOM.encodingEmpty) return;
    if (!encoder || typeof encoder !== 'object') {
        renderEncodingUnavailable();
        return;
    }

    const queue = Array.isArray(encoder.queue) ? encoder.queue : [];
    const hasCurrent = Boolean(encoder.current_file || encoder.current_job);
    const hasWork = hasCurrent || queue.length > 0;

    if (!hasWork) {
        setEncodingSummary(
            encoder.running ? 'Aucun encodage en cours' : 'Encodeur arrêté',
            encoder.running ? 'muted' : 'danger'
        );
        DOM.encodingEmpty.hidden = false;
        DOM.encodingEmptyText.textContent = encoder.running
            ? 'Aucun encodage en cours'
            : 'Encodeur arrêté';
        DOM.encodingEmptyHint.textContent = encoder.running
            ? 'Les projets déposés dans le watchfolder apparaîtront ici.'
            : 'L’encodeur n’est pas démarré.';
        DOM.encodingContent.hidden = true;
        lastQueueKey = '';
        return;
    }

    DOM.encodingEmpty.hidden = true;
    DOM.encodingContent.hidden = false;

    let summary = '';
    let tone = 'ok';
    if (!encoder.encoder_available) {
        summary = 'Encodeur indisponible';
        tone = 'danger';
    } else if (!encoder.running) {
        summary = `Encodeur arrêté${queue.length ? ` · ${queue.length} en attente` : ''}`;
        tone = 'danger';
    } else if (encoder.paused) {
        summary = `En pause${queue.length ? ` · ${queue.length} en attente` : ''}`;
        tone = 'warning';
    } else if (hasCurrent) {
        summary = `Encodage en cours${queue.length ? ` · ${queue.length} en attente` : ''}`;
    } else {
        summary = `${queue.length} en attente`;
        tone = 'warning';
    }
    setEncodingSummary(summary, tone);

    const progress = encoder.current_progress && typeof encoder.current_progress === 'object'
        ? encoder.current_progress
        : {};
    const currentPercent = clampPercent(progress.percent);

    // Barre globale : jobs terminés + fraction du job courant, sur le total du lot.
    const batch = encoder.batch && typeof encoder.batch === 'object' ? encoder.batch : {};
    let total = Number(batch.total);
    if (!Number.isFinite(total) || total <= 0) {
        total = queue.length + (hasCurrent ? 1 : 0);
    }
    let completed = Number(batch.completed);
    if (!Number.isFinite(completed) || completed < 0) completed = 0;
    completed = Math.min(completed, total);
    const currentFraction = currentPercent === null ? 0 : currentPercent / 100;
    const globalPercent = total > 0
        ? clampPercent(((completed + currentFraction) / total) * 100)
        : null;

    setProgressValue(
        DOM.globalProgressBar,
        globalPercent,
        'Progression globale indisponible'
    );
    if (DOM.globalProgressText) {
        DOM.globalProgressText.textContent = total > 0
            ? `${completed} / ${total} projet${total > 1 ? 's' : ''} · ${formatPercent(globalPercent)}`
            : '—';
    }

    if (DOM.currentEncoding) DOM.currentEncoding.hidden = !hasCurrent;
    if (hasCurrent) {
        const displayName = encoder.current_display_name
            || encoder.current_file
            || encoder.current_job
            || 'Projet inconnu';
        if (DOM.currentEncodingName) DOM.currentEncodingName.textContent = displayName;
        if (DOM.currentEncodingAssist) DOM.currentEncodingAssist.hidden = !encoder.current_is_assist;

        const meta = buildProjectMeta(encoder.current_project);
        if (DOM.currentEncodingMeta) {
            DOM.currentEncodingMeta.textContent = meta
                || (encoder.current_stage === 'preparing' ? 'Préparation des médias…' : 'Métadonnées indisponibles');
        }

        const isPreparing = encoder.current_stage === 'preparing';
        setProgressValue(
            DOM.currentProgressBar,
            isPreparing ? null : currentPercent,
            isPreparing ? 'Préparation des médias…' : 'Estimation indisponible'
        );
        if (DOM.currentEncodingPercent) {
            DOM.currentEncodingPercent.textContent = isPreparing
                ? 'Préparation…'
                : (currentPercent === null ? 'Estimation indisponible' : formatPercent(currentPercent));
        }

        if (DOM.currentEncodingElapsed) {
            DOM.currentEncodingElapsed.textContent = formatDuration(progress.elapsed_seconds);
        }
        if (DOM.currentEncodingEta) {
            DOM.currentEncodingEta.textContent = formatDuration(progress.eta_seconds);
        }
        if (DOM.currentEncodingSpeed) {
            DOM.currentEncodingSpeed.textContent = formatSpeed(progress.speed);
        }
        if (DOM.currentEncodingSize) {
            const written = Number(progress.written_bytes);
            const expected = Number(progress.expected_bytes);
            if (Number.isFinite(written) && written > 0) {
                DOM.currentEncodingSize.textContent = Number.isFinite(expected) && expected > 0
                    ? `${formatBytes(written)} / ${formatBytes(expected)}`
                    : formatBytes(written);
            } else if (Number.isFinite(expected) && expected > 0) {
                DOM.currentEncodingSize.textContent = `0 o / ${formatBytes(expected)}`;
            } else {
                DOM.currentEncodingSize.textContent = '—';
            }
        }
    }

    if (DOM.encodingQueueBlock) DOM.encodingQueueBlock.hidden = queue.length === 0;
    if (DOM.encodingQueueCount) {
        DOM.encodingQueueCount.textContent = queue.length
            ? `${queue.length} en attente`
            : '';
    }
    renderEncodingQueue(queue);
}

// Planifie un unique prochain cycle de polling, en annulant tout timer existant (RES-F03).
function scheduleNextStatusPoll() {
    if (statusTimeoutId) {
        clearTimeout(statusTimeoutId);
        statusTimeoutId = null;
    }
    if (isAuthenticated && !document.hidden) {
        statusTimeoutId = setTimeout(checkStatus, STATUS_POLL_INTERVAL_MS);
    }
}

// Vérifie le statut du script, du moniteur et de l'encodeur de façon cyclique
async function checkStatus() {
    if (!isAuthenticated) return;
    if (isCheckingStatus) {
        statusRefreshQueued = true;
        return;
    }

    isCheckingStatus = true;
    try {
        const data = await safeFetchJson('/api/status');
        if (!data || !isAuthenticated) return;

        failedRequests = 0;
        setOfflineStatus(false);

        const isSubmitting = Boolean(data.running);
        const isConverting = Boolean(data.converting);
        const encoder = data.encoder || {};
        const isEncoderBusy = Boolean(
            encoder.running && !encoder.paused &&
            (encoder.current_job || encoder.current_file || (encoder.queue_pending && encoder.queue_pending > 0))
        );
        updateActionButtonsState(isSubmitting, isConverting, isEncoderBusy);

        if (isSubmitting) {
            setStatusIndicator(DOM.statusIndicator, 'running');
            setStatusText(DOM.statusText, 'En cours...', 'ok');
            setStatusCardState(DOM.submissionStatusCard, 'running');
        } else {
            setStatusIndicator(DOM.statusIndicator, '');
            setStatusText(DOM.statusText, 'Prêt', 'ok');
            setStatusCardState(DOM.submissionStatusCard, 'ok');
        }

        if (data.monitor_running) {
            setStatusIndicator(DOM.monitorStatusIndicator, '');
            setStatusText(DOM.monitorStatusText, 'Actif', 'ok');
            setStatusCardState(DOM.monitorStatusCard, 'ok');
        } else {
            setStatusIndicator(DOM.monitorStatusIndicator, 'error');
            setStatusText(DOM.monitorStatusText, 'Arrêté', 'danger');
            setStatusCardState(DOM.monitorStatusCard, 'danger');
        }

        // Encodeur (prproj2ffmpeg) : état, moteur, taille de la file d'attente et job en cours
        if (DOM.encoderStatusText) DOM.encoderStatusText.title = encoder.encoder_engine || '';
        if (DOM.encoderEngineInfo) DOM.encoderEngineInfo.textContent = encoder.encoder_engine || '';

        if (!encoder.encoder_available) {
            setStatusIndicator(DOM.encoderStatusIndicator, 'error');
            setStatusText(DOM.encoderStatusText, 'script prproj2ffmpeg ou ffmpeg introuvable', 'danger');
            setStatusCardState(DOM.encoderStatusCard, 'danger');
        } else if (!encoder.running) {
            setStatusIndicator(DOM.encoderStatusIndicator, 'error');
            setStatusText(DOM.encoderStatusText, 'Arrêté', 'danger');
            setStatusCardState(DOM.encoderStatusCard, 'danger');
        } else if (encoder.paused) {
            setStatusIndicator(DOM.encoderStatusIndicator, 'paused');
            setStatusText(
                DOM.encoderStatusText,
                `En pause${encoder.queue_pending ? ` (${encoder.queue_pending} en file)` : ''}`,
                'warning'
            );
            setStatusCardState(DOM.encoderStatusCard, 'warning');
        } else {
            const pending = encoder.queue_pending ? `${encoder.queue_pending} en attente` : 'file vide';
            const encoderLabel = encoder.current_file
                ? `Encodage en cours · ${pending}`
                : (encoder.queue_pending ? `Prêt · ${pending}` : 'Prêt');
            setStatusIndicator(DOM.encoderStatusIndicator, encoder.current_file ? 'running' : '');
            setStatusText(DOM.encoderStatusText, encoderLabel, 'ok');
            setStatusCardState(DOM.encoderStatusCard, encoder.current_file ? 'running' : 'ok');
        }

        renderEncodingPanel(encoder);
    } catch (error) {
        console.error('Erreur lors de la vérification du statut:', error);
        failedRequests++;
        if (failedRequests >= OFFLINE_THRESHOLD) {
            setOfflineStatus(true);
        }
    } finally {
        isCheckingStatus = false;
        if (statusRefreshQueued && isAuthenticated && !document.hidden) {
            statusRefreshQueued = false;
            checkStatus();
        } else {
            statusRefreshQueued = false;
            scheduleNextStatusPoll();
        }
    }
}

// Dialogue de confirmation non bloquant (UX-F02) : le SSE et les timers continuent de tourner.
function askConfirmation(message, confirmLabel = 'Confirmer') {
    return new Promise((resolve) => {
        if (!DOM.confirmDialog || typeof DOM.confirmDialog.showModal !== 'function') {
            console.warn('Dialogue de confirmation indisponible dans ce navigateur.');
            resolve(false);
            return;
        }
        if (DOM.confirmDialog.open) {
            resolve(false);
            return;
        }

        DOM.confirmDialog.returnValue = '';
        if (DOM.confirmDialogMessage) {
            DOM.confirmDialogMessage.textContent = message;
        }
        if (DOM.confirmDialogConfirm) {
            DOM.confirmDialogConfirm.textContent = confirmLabel;
        }

        const handleClose = () => {
            DOM.confirmDialog.removeEventListener('close', handleClose);
            resolve(DOM.confirmDialog.returnValue === 'confirm');
        };
        DOM.confirmDialog.addEventListener('close', handleClose);

        try {
            DOM.confirmDialog.showModal();
        } catch (error) {
            DOM.confirmDialog.removeEventListener('close', handleClose);
            console.error('Impossible d’ouvrir le dialogue de confirmation:', error);
            resolve(false);
            return;
        }

        const cancelBtn = DOM.confirmDialog.querySelector('button[value="cancel"]');
        if (cancelBtn) cancelBtn.focus();
    });
}

// Action de conversion EffectCraft (.ecproj -> .prproj) (anti double-clic)
async function handleConvert() {
    if (isActionPending || isOffline || !isAuthenticated) return;

    // Verrouillage instantané de l'UI
    isActionPending = true;
    if (DOM.convertBtn) {
        DOM.convertBtn.disabled = true;
        DOM.convertBtn.classList.add('btn-loading');
        DOM.convertBtn.setAttribute('aria-busy', 'true');
    }
    if (DOM.startBtn) DOM.startBtn.disabled = true;
    if (DOM.stopBtn) DOM.stopBtn.disabled = true;
    setOptionsDisabled(true);

    try {
        const data = await safeFetchJson('/api/convert', {
            method: 'POST'
        });
        if (!data) return;

        if (data.success) {
            addLogLine(`[${nowFr()}] 🔄 ${data.message}`);
        } else {
            addLogLine(`[${nowFr()}] ❌ ${data.message}`);
        }
    } catch (error) {
        addLogLine(`[${nowFr()}] ❌ Erreur: ${error.message}`);
    } finally {
        isActionPending = false;
        if (isAuthenticated) {
            if (statusTimeoutId) {
                clearTimeout(statusTimeoutId);
                statusTimeoutId = null;
            }
            await checkStatus();
        } else {
            setOptionsDisabled(true);
        }
    }
}

// Action de démarrage du script (anti double-clic)
async function handleStart() {
    if (isActionPending || isOffline || !isAuthenticated) return;

    // Verrouillage instantané de l'UI
    isActionPending = true;
    if (DOM.convertBtn) DOM.convertBtn.disabled = true;
    if (DOM.startBtn) {
        DOM.startBtn.disabled = true;
        DOM.startBtn.classList.add('btn-loading');
    }
    if (DOM.stopBtn) DOM.stopBtn.disabled = true;
    setOptionsDisabled(true);

    const options = {
        force: DOM.forceOverwrite ? DOM.forceOverwrite.checked : false,
        clean_source_archive: DOM.cleanArchive ? DOM.cleanArchive.checked : false,
        clean_outputs: DOM.cleanOutput ? DOM.cleanOutput.checked : false
    };

    try {
        const data = await safeFetchJson('/api/start', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(options)
        });
        if (!data) return;

        if (data.success) {
            addLogLine(`[${nowFr()}] 🚀 ${data.message}`);
            // Les options destructives ne doivent pas rester armées pour une prochaine soumission.
            if (DOM.cleanArchive) DOM.cleanArchive.checked = false;
            if (DOM.cleanOutput) DOM.cleanOutput.checked = false;
            syncOptionCardsState();
        } else {
            addLogLine(`[${nowFr()}] ❌ ${data.message}`);
        }
    } catch (error) {
        addLogLine(`[${nowFr()}] ❌ Erreur: ${error.message}`);
    } finally {
        isActionPending = false;
        // Force un rafraîchissement immédiat de l'UI, sans créer de seconde boucle de polling.
        if (isAuthenticated) {
            if (statusTimeoutId) {
                clearTimeout(statusTimeoutId);
                statusTimeoutId = null;
            }
            await checkStatus();
        } else {
            setOptionsDisabled(true);
        }
    }
}

// Action d'arrêt du script (anti double-clic avec confirmation non bloquante)
async function handleStop() {
    if (isActionPending || isOffline || !isAuthenticated) return;

    const confirmed = await askConfirmation(
        'Voulez-vous arrêter la soumission et abandonner l’encodage en cours ?',
        'Arrêter et abandonner'
    );
    if (!confirmed || isActionPending || isOffline || !isAuthenticated) return;

    // Verrouillage instantané de l'UI
    isActionPending = true;
    if (DOM.convertBtn) DOM.convertBtn.disabled = true;
    if (DOM.stopBtn) {
        DOM.stopBtn.disabled = true;
        DOM.stopBtn.classList.add('btn-loading');
    }
    if (DOM.startBtn) DOM.startBtn.disabled = true;
    setOptionsDisabled(true);

    try {
        const data = await safeFetchJson('/api/stop', {
            method: 'POST'
        });
        if (!data) return;

        if (data.success) {
            addLogLine(`[${nowFr()}] ⏹️ ${data.message}`);
        } else {
            addLogLine(`[${nowFr()}] ❌ ${data.message}`);
        }
    } catch (error) {
        addLogLine(`[${nowFr()}] ❌ Erreur: ${error.message}`);
    } finally {
        isActionPending = false;
        if (isAuthenticated) {
            if (statusTimeoutId) {
                clearTimeout(statusTimeoutId);
                statusTimeoutId = null;
            }
            await checkStatus();
        } else {
            setOptionsDisabled(true);
        }
    }
}

// Charge l'historique initial des logs en une seule insertion (PERF-F01)
async function loadLogHistory() {
    try {
        const data = await safeFetchJson('/api/logs/history');
        if (!data || !Array.isArray(data.logs) || data.logs.length === 0) return;
        addLogLines(data.logs);
    } catch (error) {
        // F10 : message visible si l'historique ne peut pas être chargé
        addLogLine(`[${nowFr()}] ❌ Historique des logs indisponible: ${error.message}`);
    }
}

// Thème de l'interface (A11Y-F02 : libellé constant et état aria-checked explicite)
function applyTheme(mode) {
    const isDark = mode !== 'light';
    document.documentElement.setAttribute('data-bs-theme', isDark ? 'dark' : 'light');
    document.body.classList.toggle('dark', isDark);
    if (DOM.themeSwitch) {
        DOM.themeSwitch.checked = isDark;
        DOM.themeSwitch.setAttribute('aria-checked', String(isDark));
        DOM.themeSwitch.setAttribute('aria-label', 'Mode sombre');
    }
    if (DOM.themeLabel) DOM.themeLabel.textContent = 'Mode sombre';
}

function initTheme() {
    const stored = safeGetStorage('theme');
    applyTheme(stored === 'light' ? 'light' : 'dark');
}

// Liaison des événements UI
function bindEvents() {
    if (DOM.themeSwitch) {
        DOM.themeSwitch.addEventListener('change', () => {
            const mode = DOM.themeSwitch.checked ? 'dark' : 'light';
            safeSetStorage('theme', mode);
            applyTheme(mode);
        });
    }

    if (DOM.logContent && DOM.scrollToBottomBtn) {
        DOM.logContent.addEventListener('scroll', () => {
            const isAtBottom = DOM.logContent.scrollHeight - DOM.logContent.clientHeight - DOM.logContent.scrollTop <= 50;
            DOM.scrollToBottomBtn.hidden = isAtBottom;
        }, { passive: true });

        DOM.scrollToBottomBtn.addEventListener('click', () => {
            DOM.logContent.scrollTo({
                top: DOM.logContent.scrollHeight,
                behavior: 'smooth'
            });
            DOM.scrollToBottomBtn.hidden = true;
        });
    }

    if (DOM.convertBtn) DOM.convertBtn.addEventListener('click', handleConvert);
    if (DOM.startBtn) DOM.startBtn.addEventListener('click', handleStart);
    if (DOM.stopBtn) DOM.stopBtn.addEventListener('click', handleStop);
    if (DOM.clearLogsBtn) DOM.clearLogsBtn.addEventListener('click', clearLogsFull);

    [DOM.forceOverwrite, DOM.cleanArchive, DOM.cleanOutput].forEach((checkbox) => {
        if (checkbox) checkbox.addEventListener('change', syncOptionCardsState);
    });

    if (DOM.speechToggle) {
        DOM.speechToggle.addEventListener('change', () => {
            const announce = DOM.speechToggle.checked;
            safeSetStorage('announceLogs', announce);
            if (DOM.logContent) {
                DOM.logContent.setAttribute('aria-live', announce ? 'polite' : 'off');
            }
        });
    }

    // PERF-F02 : suspendre le polling quand l'onglet est masqué, rafraîchir au retour.
    document.addEventListener('visibilitychange', () => {
        if (!isAuthenticated) return;
        if (document.hidden) {
            if (statusTimeoutId) {
                clearTimeout(statusTimeoutId);
                statusTimeoutId = null;
            }
            return;
        }
        if (statusTimeoutId) {
            clearTimeout(statusTimeoutId);
            statusTimeoutId = null;
        }
        checkStatus();
    });
}

function initSpeech() {
    if (DOM.speechToggle) {
        const saved = safeGetStorage('announceLogs') === 'true';
        DOM.speechToggle.checked = saved;
        if (DOM.logContent) {
            DOM.logContent.setAttribute('aria-live', saved ? 'polite' : 'off');
        }
    }
}

// Initialisation globale
async function init() {
    initTheme();
    initSpeech();
    syncOptionCardsState();
    bindEvents();
    checkStatus();
    // L'historique doit être chargé avant l'ouverture du flux SSE pour éviter tout entrelacement.
    await loadLogHistory();
    if (isAuthenticated) {
        startLogStream();
    }
}

// Lancement au chargement du DOM
function boot() {
    init().catch((error) => {
        console.error('Erreur lors de l’initialisation de l’interface:', error);
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
} else {
    boot();
}
