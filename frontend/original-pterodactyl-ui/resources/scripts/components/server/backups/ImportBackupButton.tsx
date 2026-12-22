import React, { useRef, useState } from 'react';
import Button from '@/components/elements/Button';
import http from '@/api/http';
import useFlash from '@/plugins/useFlash';
import { ServerContext } from '@/state/server';
import getServerBackups from '@/api/swr/getServerBackups';

/** Importa un backup .zip/.tar.gz caricato dall'utente (server fermo richiesto). */
const ImportBackupButton = () => {
    const uuid = ServerContext.useStoreState((state) => state.server.data!.uuid);
    const { clearFlashes, clearAndAddHttpError, addFlash } = useFlash();
    const { mutate } = getServerBackups();
    const input = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);

    const onFile = async (file: File) => {
        if (!window.confirm(`Importare "${file.name}"? I file del server verranno sovrascritti (viene creato un backup di sicurezza). Il server deve essere fermo.`)) return;
        setBusy(true); clearFlashes('backups');
        const form = new FormData();
        form.append('backup', file);
        form.append('confirm', 'true');
        try {
            await http.post(`/api/client/servers/${uuid}/backups/import`, form, {
                headers: { 'Content-Type': 'multipart/form-data' },
            });
            addFlash({ key: 'backups', type: 'success', message: 'Backup importato correttamente.' });
            mutate();
        } catch (error) {
            clearAndAddHttpError({ error, key: 'backups' });
        } finally { setBusy(false); if (input.current) input.current.value = ''; }
    };

    return (
        <>
            <input ref={input} type={'file'} accept={'.zip,.tar.gz,.tgz'} css={{ display: 'none' }}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); }} />
            <Button isLoading={busy} disabled={busy} onClick={() => input.current?.click()}>
                Import backup
            </Button>
        </>
    );
};

export default ImportBackupButton;
