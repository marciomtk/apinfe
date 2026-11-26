import { Router } from 'express';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { chavesImportadas, excluirCompra, importarCompras, listarComprasPagina, obterCompra, salvarCompra, zCompra, zFiltroCompras, zImportarCompras } from './servico.js';

/** /api/compras — compras, pedidos e cotações da empresa */
export const comprasRotas = Router();

// GET /api/compras?pagina=&limite=&aba=&de=&ate=&busca=&tipos=&ordem=&direcao= → página da listagem e contagem por aba
comprasRotas.get('/', async (req, res) => {
  const f = validar(zFiltroCompras, req.query);
  res.json(await noTenant(req, (trx) => listarComprasPagina(trx, f)));
});

// GET /api/compras/chaves-nfe → chaves das NF-e que já viraram compra
comprasRotas.get('/chaves-nfe', async (req, res) => {
  res.json(await noTenant(req, chavesImportadas));
});

// POST /api/compras/importar { compras } → traz as compras que estavam só no navegador (mantém id e número)
comprasRotas.post('/importar', async (req, res) => {
  const { compras } = validar(zImportarCompras, req.body);
  res.json(await noTenant(req, (trx) => importarCompras(trx, compras)));
});

// GET /api/compras/:id → uma compra
comprasRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obterCompra(trx, id)));
});

// PUT /api/compras/:id → cria (a API gera o número) ou altera a compra
comprasRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zCompra, { ...req.body, id });
  res.json(await noTenant(req, (trx) => salvarCompra(trx, id, d)));
});

// DELETE /api/compras/:id → exclui (recusa se a conta a pagar tiver pagamento) e devolve o estoque: { saldos }
comprasRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => excluirCompra(trx, id)));
});
