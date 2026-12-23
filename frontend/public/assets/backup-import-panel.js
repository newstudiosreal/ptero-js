(function () {
    'use strict';

    var ROOT_ID = 'ptero-backup-import-root';

    function parseBackupsRoute(pathname) {
        var match = /^\/server\/([^/]+)\/backups\/?$/.exec(pathname || '');
        return match ? decodeURIComponent(match[1]) : null;
    }

    function csrfToken() {
        var meta = document.querySelector('meta[name="csrf-token"]');
        return meta ? meta.getAttribute('content') || '' : '';
    }

    function ensureRoot() {
        var root = document.getElementById(ROOT_ID);
        if (root) return root;

        root = document.createElement('div');
        root.id = ROOT_ID;
        root.style.cssText = [
            'position:fixed',
            'right:1.25rem',
            'bottom:1.25rem',
            'z-index:9999',
            'display:none',
            'align-items:center',
            'gap:.6rem',
            'font-family:inherit',
        ].join(';');

        var status = document.createElement('span');
        status.id = ROOT_ID + '-status';
        status.style.cssText = [
            'display:none',
            'max-width:22rem',
            'padding:.55rem .8rem',
            'border-radius:.375rem',
            'background:#1f2933',
            'border:1px solid #3c4b5c',
            'color:#e2e8f0',
            'font-size:.82rem',
            'box-shadow:0 4px 14px rgba(0,0,0,.3)',
        ].join(';');

        var input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zip,.tar.gz,.tgz';
        input.style.display = 'none';

        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Import backup';
        button.style.cssText = [
            'padding:.6rem 1.1rem',
            'border:0',
            'border-radius:.375rem',
            'background:#2563eb',
            'color:#fff',
            'font-size:.875rem',
            'font-weight:600',
            'cursor:pointer',
            'box-shadow:0 4px 14px rgba(0,0,0,.3)',
        ].join(';');

        function setStatus(text, isError) {
            status.textContent = text || '';
            status.style.display = text ? 'block' : 'none';
            status.style.borderColor = isError ? '#b91c1c' : '#3c4b5c';
            status.style.color = isError ? '#fecaca' : '#e2e8f0';
        }

        button.addEventListener('click', function () {
            if (!button.disabled) input.click();
        });

        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            input.value = '';
            if (!file) return;

            var serverId = parseBackupsRoute(window.location.pathname);
            if (!serverId) return;

            if (!/\.(zip|tar\.gz|tgz)$/i.test(file.name)) {
                setStatus('Formato non supportato: usa .zip o .tar.gz', true);
                return;
            }
            if (!window.confirm(
                'Importare "' + file.name + '"?\n\n' +
                'I file del server verranno sovrascritti (viene prima creato un backup di sicurezza). ' +
                'Il server deve essere fermo.'
            )) return;

            var form = new FormData();
            form.append('backup', file);
            form.append('confirm', 'true');

            var xhr = new XMLHttpRequest();
            xhr.open('POST', '/api/client/servers/' + encodeURIComponent(serverId) + '/backups/import');
            xhr.setRequestHeader('X-CSRF-TOKEN', csrfToken());
            xhr.setRequestHeader('Accept', 'application/json');
            xhr.withCredentials = true;

            button.disabled = true;
            button.style.opacity = '.6';
            button.textContent = 'Import in corso…';
            setStatus('Caricamento 0%', false);

            xhr.upload.addEventListener('progress', function (event) {
                if (event.lengthComputable) {
                    var pct = Math.round((event.loaded / event.total) * 100);
                    setStatus(pct >= 100 ? 'Estrazione in corso…' : 'Caricamento ' + pct + '%', false);
                }
            });

            function finish() {
                button.disabled = false;
                button.style.opacity = '';
                button.textContent = 'Import backup';
            }

            xhr.addEventListener('load', function () {
                finish();
                var data = null;
                try { data = JSON.parse(xhr.responseText); } catch (e) { /* risposta non JSON */ }
                if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
                    setStatus('Backup importato: ' + data.files + ' file. Ricarico…', false);
                    window.setTimeout(function () { window.location.reload(); }, 1200);
                    return;
                }
                var detail = data && data.errors && data.errors[0] && data.errors[0].detail;
                setStatus(detail || ('Import fallito (HTTP ' + xhr.status + ').'), true);
            });
            xhr.addEventListener('error', function () {
                finish();
                setStatus('Errore di rete durante l\'import.', true);
            });

            xhr.send(form);
        });

        root.appendChild(status);
        root.appendChild(input);
        root.appendChild(button);
        document.body.appendChild(root);
        return root;
    }

    function syncVisibility() {
        var root = ensureRoot();
        root.style.display = parseBackupsRoute(window.location.pathname) ? 'flex' : 'none';
    }

    // La SPA cambia rotta senza ricaricare la pagina: ricontrolla periodicamente.
    syncVisibility();
    window.setInterval(syncVisibility, 500);
    window.addEventListener('popstate', syncVisibility);
})();
