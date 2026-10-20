import { Router } from 'express';
import { exigirAdministrador } from '../../core/auth/middleware.js';
import { noTenant, validar } from '../../core/http.js';
import { listarLogsErp, zFiltroLogs } from '../plataforma/logs/servico.js';

/** /api/logs — auditoria do ERP da empresa logada (quem fez o quê, quando e o que mudou). Só administradores. */
export const logsErpRotas = Router();
logsErpRotas.use(exigirAdministrador);

// GET /api/logs?inicio=&fim=&usuarioId=&acao=&entidade=&busca=&pagina=1&limite=50 → { itens, total }
logsErpRotas.get('/', async (req, res) => {
  const filtro = validar(zFiltroLogs, req.query);
  res.json(await noTenant(req, (trx) => listarLogsErp(trx, filtro)));
});
