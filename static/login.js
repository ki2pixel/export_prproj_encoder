// Gestion du thème (dark par défaut) et de l'affichage du mot de passe sur /login
(function () {
    'use strict';

    function getStoredTheme() {
        try {
            return window.localStorage.getItem('theme');
        } catch (error) {
            return null;
        }
    }

    function applyLoginTheme() {
        const stored = getStoredTheme();
        const isDark = stored !== 'light';
        document.documentElement.setAttribute('data-bs-theme', isDark ? 'dark' : 'light');
        document.body.classList.toggle('dark', isDark);
    }

    function initPasswordToggle() {
        const toggleBtn = document.getElementById('togglePasswordBtn');
        const passwordInput = document.getElementById('password');
        const toggleIcon = document.getElementById('togglePasswordIcon');
        if (!toggleBtn || !passwordInput) return;

        toggleBtn.addEventListener('click', () => {
            const reveal = passwordInput.type === 'password';
            passwordInput.type = reveal ? 'text' : 'password';
            toggleBtn.setAttribute('aria-pressed', String(reveal));
            toggleBtn.setAttribute(
                'aria-label',
                reveal ? 'Masquer le mot de passe' : 'Afficher le mot de passe'
            );
            if (toggleIcon) {
                toggleIcon.classList.toggle('tabler-eye', reveal);
                toggleIcon.classList.toggle('tabler-eye-off', !reveal);
            }
        });
    }

    function boot() {
        applyLoginTheme();
        initPasswordToggle();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
