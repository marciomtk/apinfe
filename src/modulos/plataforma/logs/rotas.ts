import { Router } from 'express';
import { exigirMaster } from '../../../core/auth/middleware.js';
import { naPlataforma, validar } from '../../../core/http.js';
import { listarLogsPlataforma, zFiltroLogs } from './servico.js';

/** /api/plataforma/logs — auditoria da área /adm (só master) */
export const logsRotas = Router();
logsRotas.use(exigirMaster);

// GET /api/plataforma/logs?inicio=&fim=&usuarioId=&acao=&entidade=&tenantId=&busca=&pagina=1&limite=50 → { itens, total }
logsRotas.get('/', async (req, res) => {
  const filtro = validar(zFiltroLogs, req.query);
  res.json(await naPlataforma(req, (trx) => listarLogsPlataforma(trx, filtro)));
});
