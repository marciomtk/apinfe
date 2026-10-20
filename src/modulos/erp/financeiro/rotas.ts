import { Router, type Request } from 'express';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { alterarConta, criarConta, definirPadrao, excluirConta, listarContas, obterConta, zConta } from './contas.js';
import { alterarForma, criarForma, excluirForma, listarFormas, MEIOS_NFE, zForma } from './formas.js';
import { listarContasPadrao, salvarContasPadrao, zContasPadrao } from './contasPadrao.js';
import { z } from 'zod';
import { apagarArquivos } from '../arquivos.js';
import { apagarAnexo } from '../../../core/r2.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import {
  alterarCategoria,
  criarCategoria,
  excluirCategoria,
  listarCategorias,
  listarPadrao,
  migrarCategoria,
  salvarPadrao,
  zAlterarCategoria,
  zCategoriasPadrao,
  zNovaCategoria,
} from './categorias.js';
import { excluirCentro, listarCentros, salvarCentro, zCentro } from './centros.js';
import { arquivosDosLancamentos, excluirLancamentos, listarLancamentos, obterLancamento, saldosAntes, salvarLancamento, type LancamentoEntrada, zFiltroLancamentos, zLancamento, zSaldos } from './lancamentos.js';

/** /api/contas-financeiras — contas financeiras da empresa logada */
/** /api/contas-padrao — conta de cada operação automática (recebimentos, pagamentos, suprimento, sangria) */
export const contasPadraoRotas = Router();

contasPadraoRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarContasPadrao));
});

contasPadraoRotas.put('/', async (req, res) => {
  const d = validar(zContasPadrao, req.body);
  res.json(await noTenant(req, (trx) => salvarContasPadrao(trx, d)));
});

export const contasFinanceirasRotas = Router();

contasFinanceirasRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarContas));
});

contasFinanceirasRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obterConta(trx, id)));
});

contasFinanceirasRotas.post('/', async (req, res) => {
  const dados = validar(zConta, req.body);
  res.status(201).json(await noTenant(req, (trx) => criarConta(trx, dados)));
});

contasFinanceirasRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zConta, req.body);
  res.json(await noTenant(req, (trx) => alterarConta(trx, id, dados)));
});

// POST /api/contas-financeiras/:id/padrao → lista atualizada
contasFinanceirasRotas.post('/:id/padrao', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => definirPadrao(trx, id)));
});

contasFinanceirasRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirConta(trx, id));
  res.sendStatus(204);
});

/** /api/formas-pagamento — formas de pagamento e a conta onde cada uma cai */
export const formasPagamentoRotas = Router();

// GET /api/formas-pagamento[?pos=1] → pos=1: só as aceitas pelo app da maquininha (POS)
formasPagamentoRotas.get('/', async (req, res) => {
  const pos = req.query.pos === '1' || req.query.pos === 'true';
  res.json(await noTenant(req, (trx) => listarFormas(trx, { pos })));
});

// GET /api/formas-pagamento/meios-nfe → códigos tPag para o combo
formasPagamentoRotas.get('/meios-nfe', (_req, res) => {
  res.json(Object.entries(MEIOS_NFE).map(([codigo, descricao]) => ({ codigo, descricao })));
});

formasPagamentoRotas.post('/', async (req, res) => {
  const dados = validar(zForma, req.body);
  res.status(201).json(await noTenant(req, (trx) => criarForma(trx, dados)));
});

formasPagamentoRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const dados = validar(zForma, req.body);
  res.json(await noTenant(req, (trx) => alterarForma(trx, id, dados)));
});

formasPagamentoRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirForma(trx, id));
  res.sendStatus(204);
});

/** /api/categorias-financeiras — plano de contas da empresa e categorias das operações automáticas */
export const categoriasRotas = Router();

categoriasRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarCategorias));
});

// GET /api/categorias-financeiras/padrao → [{ id: operação, categoriaId }]
categoriasRotas.get('/padrao', async (req, res) => {
  res.json(await noTenant(req, listarPadrao));
});

// PUT /api/categorias-financeiras/padrao [{ operacao, categoriaId }]
categoriasRotas.put('/padrao', async (req, res) => {
  const vinculos = validar(zCategoriasPadrao, req.body);
  res.json(await noTenant(req, (trx) => salvarPadrao(trx, vinculos)));
});

categoriasRotas.post('/', async (req, res) => {
  const d = validar(zNovaCategoria, req.body);
  res.status(201).json(await noTenant(req, (trx) => criarCategoria(trx, d)));
});

categoriasRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zAlterarCategoria, req.body);
  res.json(await noTenant(req, (trx) => alterarCategoria(trx, id, d)));
});

// POST /api/categorias-financeiras/:id/migrar { para } → a nova herda os vínculos e esta é removida
categoriasRotas.post('/:id/migrar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { para } = validar(z.object({ para: zUuid }), req.body);
  await noTenant(req, (trx) => migrarCategoria(trx, id, para));
  res.sendStatus(204);
});

categoriasRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirCategoria(trx, id));
  res.sendStatus(204);
});

/** /api/centros-custo — centros de custo da empresa */
export const centrosRotas = Router();

centrosRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, listarCentros));
});

centrosRotas.post('/', async (req, res) => {
  const d = validar(zCentro, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarCentro(trx, null, d)));
});

centrosRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zCentro, req.body);
  res.json(await noTenant(req, (trx) => salvarCentro(trx, id, d)));
});

centrosRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirCentro(trx, id));
  res.sendStatus(204);
});

/** /api/lancamentos — contas a pagar (despesa) e a receber (receita), com parcelas, rateio e baixas */
export const lancamentosRotas = Router();

// GET /api/lancamentos?tipo=despesa&de=2026-10-01&ate=2026-10-31 (período pelo vencimento das parcelas)
lancamentosRotas.get('/', async (req, res) => {
  const f = validar(zFiltroLancamentos, req.query);
  res.json(await noTenant(req, (trx) => listarLancamentos(trx, f)));
});

// GET /api/lancamentos/existe?tipo=despesa → { existe } (a tela mostra o "comece por aqui" só sem nenhum lançamento)
lancamentosRotas.get('/existe', async (req, res) => {
  const { tipo } = validar(z.object({ tipo: z.enum(['despesa', 'receita']) }), req.query);
  const r = await noTenant(req, (trx) => trx.selectFrom('lancamentos').select('id').where('tipo', '=', tipo).limit(1).executeTakeFirst());
  res.json({ existe: !!r });
});

lancamentosRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obterLancamento(trx, id)));
});

/** Grava o lançamento e apaga os arquivos que saíram dele (registro na transação; R2 depois) */
async function gravarLancamento(req: Request, idUrl: string | null, d: LancamentoEntrada) {
  const { lancamento, chaves } = await noTenant(req, async (trx) => {
    const id = idUrl ?? d.id;
    const antes = id ? await arquivosDosLancamentos(trx, [id]) : [];
    const lancamento = await salvarLancamento(trx, idUrl, d);
    const agora = new Set(await arquivosDosLancamentos(trx, [lancamento.id]));
    return { lancamento, chaves: await apagarArquivos(trx, antes.filter((a) => !agora.has(a))) };
  });
  for (const chave of chaves) await apagarAnexo(chave).catch((e) => console.error('Falha ao apagar o anexo no R2:', e));
  return lancamento;
}

// POST /api/lancamentos (lançamento completo; o id pode vir do front)
lancamentosRotas.post('/', async (req, res) => {
  const d = validar(zLancamento, req.body);
  res.status(201).json(await gravarLancamento(req, null, d));
});

// POST /api/lancamentos/importar { lancamentos } → { criados } (planilha de lançamentos: tudo ou nada, numa transação)
const zImportacaoPlanilha = z.object({
  lancamentos: z.array(z.record(z.string(), z.unknown())).min(1, 'A planilha não tem lançamentos').max(2000, 'Importe no máximo 2.000 lançamentos por vez'),
});
lancamentosRotas.post('/importar', async (req, res) => {
  const { lancamentos } = validar(zImportacaoPlanilha, req.body);
  const dados = lancamentos.map((l, i) => {
    const r = zLancamento.safeParse({ ...l, id: null, origem: 'importacao' });
    if (!r.success) throw requisicaoInvalida(`Lançamento ${i + 1} da planilha: ${r.error.issues[0].message}`);
    return r.data;
  });
  const criados = await noTenant(req, async (trx) => {
    for (const d of dados) await salvarLancamento(trx, null, d);
    return dados.length;
  });
  res.status(201).json({ criados });
});

// PUT /api/lancamentos/:id (substitui parcelas, rateio e baixas pela versão enviada)
lancamentosRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zLancamento, req.body);
  res.json(await gravarLancamento(req, id, d));
});

// DELETE /api/lancamentos { ids: [...] }
lancamentosRotas.delete('/', async (req, res) => {
  const { ids } = validar(z.object({ ids: z.array(zUuid).min(1).max(500) }), req.body);
  // Os anexos vão junto: registro na mesma transação; o arquivo no R2 depois (sem travar a exclusão)
  const { excluidos, chaves } = await noTenant(req, async (trx) => {
    const arquivos = await arquivosDosLancamentos(trx, ids);
    const n = await excluirLancamentos(trx, ids);
    return { excluidos: n, chaves: await apagarArquivos(trx, arquivos) };
  });
  for (const chave of chaves) await apagarAnexo(chave).catch((e) => console.error('Falha ao apagar o anexo no R2:', e));
  res.json({ excluidos });
});

/** /api/financeiro — consultas do financeiro (extrato, fluxo de caixa) */
export const financeiroRotas = Router();

// GET /api/financeiro/transferencias?de&ate → transferências entre contas no período (pela data)
const zPeriodoTransf = z.object({ de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
financeiroRotas.get('/transferencias', async (req, res) => {
  const f = validar(zPeriodoTransf, req.query);
  const lista = await noTenant(req, (trx) =>
    trx
      .selectFrom('transferencias')
      .select(['id', 'data', 'contaOrigemId', 'contaDestinoId', 'valor', 'descricao', 'observacao', 'caixaMovimentoId'])
      .$if(!!f.de, (q) => q.where('data', '>=', f.de!))
      .$if(!!f.ate, (q) => q.where('data', '<=', f.ate!))
      .orderBy('data')
      .orderBy('codigo')
      .execute(),
  );
  res.json(lista.map((t) => ({ ...t, valor: Number(t.valor) })));
});

// GET /api/financeiro/saldos?ate=2026-10-01 → [{ contaId, saldo }] realizado antes da data
financeiroRotas.get('/saldos', async (req, res) => {
  const { ate } = validar(zSaldos, req.query);
  res.json(await noTenant(req, (trx) => saldosAntes(trx, ate)));
});

// GET /api/financeiro/uso → ids de contas, categorias e centros que têm lançamentos (decide excluir × migrar)
financeiroRotas.get('/uso', async (req, res) => {
  res.json(
    await noTenant(req, async (trx) => {
      const distintos = async (q: Promise<{ id: string | null }[]>) => [...new Set((await q).map((r) => r.id).filter((x): x is string => !!x))];
      const [contasL, contasP, contasB, categoriasL, categoriasR, centrosL, centrosR] = await Promise.all([
        distintos(trx.selectFrom('lancamentos').select('contaId as id').distinct().execute()),
        distintos(trx.selectFrom('lancamentoParcelas').select('contaId as id').distinct().execute()),
        distintos(trx.selectFrom('parcelaBaixas').select('contaId as id').distinct().execute()),
        distintos(trx.selectFrom('lancamentos').select('categoriaId as id').distinct().execute()),
        distintos(trx.selectFrom('lancamentoRateios').select('categoriaId as id').distinct().execute()),
        distintos(trx.selectFrom('lancamentos').select('centroId as id').distinct().execute()),
        distintos(trx.selectFrom('lancamentoRateios').select('centroId as id').distinct().execute()),
      ]);
      return {
        contas: [...new Set([...contasL, ...contasP, ...contasB])],
        categorias: [...new Set([...categoriasL, ...categoriasR])],
        centros: [...new Set([...centrosL, ...centrosR])],
      };
    }),
  );
});
