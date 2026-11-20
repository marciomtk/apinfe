import { Router, type Request } from 'express';
import { naoAutenticado } from '../../../core/erros.js';
import { contextoDireto } from '../../../db/contexto.js';
import { noTenant, repetirSeConcorrencia, validar, zUuid } from '../../../core/http.js';
import {
  abrirCaixa,
  estadoCaixas,
  desfaturar,
  estornar,
  receber,
  recebimentosDe,
  fecharCaixa,
  linhasConferencia,
  deixadoTravado,
  reabrirCaixa,
  listarSessoes,
  obterSessao,
  registrarVenda,
  sangria,
  suprimento,
  type UsuarioCaixa,
  zAbrir,
  zEstornar,
  zReceber,
  zFechar,
  zFiltroSessoes,
  zMovimentoGaveta,
  zVenda,
} from './caixa.js';
import { enviarComprovante, zComprovanteEmail } from './comprovante.js';
import { alterarVendaPdv, conferirVendaPdv, excluirVendaPdv, listarVendasPdv, obterVendaPdv, registrarVendaPdv, zFiltroVendasPdv, zVendaPdv } from './vendasPdv.js';

/** /api/caixa — frente de caixa: caixas, abertura/fechamento, suprimento, sangria, vendas e faturamento */
export const caixaRotas = Router();

const usuario = (req: Request): UsuarioCaixa => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  return { id: u.id, perfil: u.perfil };
};
const sessaoDaUrl = (req: Request) => validar(zUuid, req.params.id);
/** Contexto para as chamadas diretas ao banco (uma ida: venda e exclusão do PDV) */
const contextoDaRequisicao = (req: Request) => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  return contextoDireto(u.tenantId, u.id);
};

// GET /api/caixa → caixas com a situação (aberto/fechado), gaveta e se o usuário pode operá-lo
caixaRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, (trx) => estadoCaixas(trx, usuario(req))));
});

// POST /api/caixa/abrir { contaId, valor } → sessão aberta
caixaRotas.post('/abrir', async (req, res) => {
  const d = validar(zAbrir, req.body);
  res.status(201).json(await noTenant(req, (trx) => abrirCaixa(trx, d, usuario(req))));
});

// GET /api/caixa/sessoes?de&ate&contaId → aberturas do período (sem os movimentos)
caixaRotas.get('/sessoes', async (req, res) => {
  const f = validar(zFiltroSessoes, req.query);
  res.json(await noTenant(req, (trx) => listarSessoes(trx, f)));
});

// GET /api/caixa/sessoes/:id → abertura com resumo e movimentos
caixaRotas.get('/sessoes/:id', async (req, res) => {
  const id = sessaoDaUrl(req);
  res.json(await noTenant(req, (trx) => obterSessao(trx, id)));
});

caixaRotas.post('/sessoes/:id/suprimento', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zMovimentoGaveta, req.body);
  res.json(await noTenant(req, (trx) => suprimento(trx, id, d, usuario(req))));
});

caixaRotas.post('/sessoes/:id/sangria', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zMovimentoGaveta, req.body);
  res.json(await noTenant(req, (trx) => sangria(trx, id, d, usuario(req))));
});

// GET /api/caixa/sessoes/:id/conferencia → { linhas (forma e valor esperado), deixadoTravado }
// deixadoTravado: caixa reaberto que já tem aberturas depois dele = o que precisa ficar na gaveta (null = livre)
caixaRotas.get('/sessoes/:id/conferencia', async (req, res) => {
  const id = sessaoDaUrl(req);
  const r = await noTenant(req, async (trx) => ({ linhas: await linhasConferencia(trx, id), deixadoTravado: await deixadoTravado(trx, id) }));
  res.json({ linhas: r.linhas.map(({ chave, nome, sistema, dinheiro }) => ({ chave, nome, sistema, dinheiro })), deixadoTravado: r.deixadoTravado });
});

caixaRotas.post('/sessoes/:id/fechar', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zFechar, req.body);
  res.json(await noTenant(req, (trx) => fecharCaixa(trx, id, d, usuario(req))));
});

// POST /api/caixa/sessoes/:id/reabrir — reabre uma abertura fechada, se o caixa não estiver aberto (só administrador)
caixaRotas.post('/sessoes/:id/reabrir', async (req, res) => {
  const id = sessaoDaUrl(req);
  res.json(await noTenant(req, (trx) => reabrirCaixa(trx, id, usuario(req))));
});

// POST /api/caixa/sessoes/:id/vendas — venda do PDV paga no caixa
caixaRotas.post('/sessoes/:id/vendas', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zVenda, req.body);
  res.status(201).json(await noTenant(req, (trx) => registrarVenda(trx, id, d, usuario(req))));
});

// POST /api/caixa/sessoes/:id/vendas-pdv — grava a venda do PDV numa transação só (estoque, conta a receber,
// recebimentos no caixa e a venda). Idempotente pelo id: repetir devolve a venda já gravada (repetida: true)
caixaRotas.post('/sessoes/:id/vendas-pdv', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zVendaPdv, req.body);
  conferirVendaPdv(d);
  const u = usuario(req);
  // Uma ida ao banco (o comando é a transação); repete sozinha em deadlock/espera de trava
  const venda = await repetirSeConcorrencia(() => registrarVendaPdv(contextoDaRequisicao(req), id, d, u));
  res.status(venda.repetida ? 200 : 201).json(venda);
});

// GET /api/caixa/vendas-pdv/:id → a venda (conferir se uma venda com resposta perdida foi gravada)
caixaRotas.get('/vendas-pdv/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obterVendaPdv(trx, id)));
});

// GET /api/caixa/vendas-pdv?pagina&limite&sessaoId&de&ate&busca → { itens, total, pagina, limite }
caixaRotas.get('/vendas-pdv', async (req, res) => {
  usuario(req);
  const f = validar(zFiltroVendasPdv, req.query);
  res.json(await noTenant(req, (trx) => listarVendasPdv(trx, f)));
});

// PUT /api/caixa/vendas-pdv/:id — altera a venda (mesmo corpo da gravação; mesmo id e número), numa transação só:
// estoque pela diferença, parcelas e recebimentos do caixa refeitos. NFC-e não emitida e caixa da venda aberto
caixaRotas.put('/vendas-pdv/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zVendaPdv, { ...req.body, id });
  conferirVendaPdv(d);
  const u = usuario(req);
  res.json(await repetirSeConcorrencia(() => alterarVendaPdv(contextoDaRequisicao(req), id, d, u)));
});

// DELETE /api/caixa/vendas-pdv/:id — exclui a venda (NFC-e não emitida, caixa ainda aberto)
caixaRotas.delete('/vendas-pdv/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const u = usuario(req);
  res.json(await repetirSeConcorrencia(() => excluirVendaPdv(contextoDaRequisicao(req), id, u)));
});

// POST /api/caixa/vendas/email { para, venda } — comprovante da venda do PDV por e-mail (tela "Venda concluída")
caixaRotas.post('/vendas/email', async (req, res) => {
  usuario(req);
  const d = validar(zComprovanteEmail, req.body);
  res.json(await noTenant(req, (trx) => enviarComprovante(trx, d)));
});

// POST /api/caixa/sessoes/:id/receber { lancamentoId?, cabecalho, pagamentos, origem, origemId } → { lancamentoId }
// Entrada parcial ou faturamento da OS: pagamentos novos viram parcelas; à vista entra recebido no caixa
caixaRotas.post('/sessoes/:id/receber', async (req, res) => {
  const id = sessaoDaUrl(req);
  const d = validar(zReceber, req.body);
  res.status(201).json(await noTenant(req, (trx) => receber(trx, id, d, usuario(req))));
});

// GET /api/caixa/recebimentos/:lancamentoId → { pagos: [...], aberto } (pagamentos e de qual caixa vieram)
caixaRotas.get('/recebimentos/:lancamentoId', async (req, res) => {
  const id = validar(zUuid, req.params.lancamentoId);
  res.json(await noTenant(req, (trx) => recebimentosDe(trx, id)));
});

// POST /api/caixa/estornar { lancamentoId, numero, sessaoId?, categoriaId?, observacao } → { modo }
caixaRotas.post('/estornar', async (req, res) => {
  const d = validar(zEstornar, req.body);
  res.json(await noTenant(req, (trx) => estornar(trx, d, usuario(req))));
});

// POST /api/caixa/desfaturar/:lancamentoId → { lancamentoId | null } (tira o que está em aberto)
caixaRotas.post('/desfaturar/:lancamentoId', async (req, res) => {
  const id = validar(zUuid, req.params.lancamentoId);
  res.json(await noTenant(req, (trx) => desfaturar(trx, id)));
});
