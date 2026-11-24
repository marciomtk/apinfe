import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import type { GrupoMovCaixa, TipoMovCaixa } from '../../../db/esquema.js';
import { conflito, naoEncontrado, requisicaoInvalida, semPermissao } from '../../../core/erros.js';
import { zTexto, zUuid } from '../../../core/http.js';
import { excluirLancamentos, salvarLancamento, zLancamento } from '../financeiro/lancamentos.js';
import { contaDaOperacao } from '../financeiro/contasPadrao.js';

/*
 * Frente de caixa. Um caixa é uma conta caixinha marcada como caixa (contas_financeiras.frente_caixa).
 * Regras:
 *  - só uma abertura (sessão) em andamento por caixa;
 *  - quem opera: os usuários vinculados ao caixa (nenhum vinculado = todos); administrador sempre pode;
 *  - abrir com valor diferente do último fechamento registra suprimento (a mais) ou sangria (a menos);
 *  - gaveta = saldo inicial + suprimentos + entradas em dinheiro − sangrias;
 *  - faturar (ex.: OS) exige caixa aberto: grava a conta a receber (pode ter várias formas de pagamento,
 *    uma por parcela) e as parcelas pagas na hora já recebem a baixa e entram no caixa (dinheiro cai na
 *    gaveta; as demais formas na conta da forma de pagamento).
 */

export interface UsuarioCaixa {
  id: string;
  perfil: 'administrador' | 'usuario';
}

const zValor = z.coerce
  .number()
  .min(0, 'Valor inválido')
  .max(1e13)
  .transform((v) => Math.round(v * 100) / 100);
const zPositivo = zValor.refine((v) => v > 0, 'Informe um valor maior que zero');
const GRUPOS = ['dinheiro', 'credito', 'debito', 'pix', 'outros'] as const;

export const zAbrir = z.object({ contaId: zUuid, valor: zValor });
export const zMovimentoGaveta = z.object({ valor: zPositivo, contaId: zUuid.nullish(), observacao: zTexto(500) });
/**
 * Fechamento: conferência por forma (chave da linha → valor conferido) e o dinheiro que fica na gaveta.
 * `conferido` sozinho (formato antigo) = dinheiro contado; as demais formas são dadas como conferidas.
 */
export const zFechar = z.object({
  conferido: zValor.optional(),
  conferencia: z.array(z.object({ chave: z.string().max(80), conferido: zValor })).max(60).default([]),
  /** Dinheiro que fica na gaveta (sem informar: tudo o que foi conferido) */
  deixar: zValor.optional(),
});
export const zVenda = z.object({
  descricao: z.string().trim().min(1).max(200),
  /** Sem a forma cadastrada (vendas antigas): o grupo informado. Com ela, o grupo sai do meio da NF-e da forma */
  grupo: z.enum(GRUPOS).optional(),
  formaPagamentoId: zUuid.nullish(),
  valor: zPositivo,
  origemId: zTexto(60),
  observacao: zTexto(500),
});
const zDataIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
/**
 * Recebimento (entrada parcial ou faturamento da OS): pagamentos novos que viram parcelas da conta a receber
 * da OS (criada no 1º recebimento). À vista entra recebido agora; parcelado fica em aberto.
 */
export const zReceber = z.object({
  /** Conta a receber da OS (vazio no 1º recebimento) */
  lancamentoId: zUuid.nullish(),
  cabecalho: z.object({
    descricao: z.string().trim().min(1).max(200),
    pessoaId: zUuid.nullish(),
    categoriaId: zUuid,
    centroId: zUuid.nullish(),
    competencia: zDataIso,
    codigoReferencia: zTexto(60),
  }),
  pagamentos: z
    .array(
      z.object({
        forma: zUuid,
        /** Recebido agora (à vista ou forma que gera quitado): as parcelas já nascem pagas */
        aVista: z.boolean(),
        parcelas: z.array(z.object({ vencimento: zDataIso, valor: zPositivo })).min(1).max(360),
      }),
    )
    .min(1, 'Insira ao menos um pagamento')
    .max(50),
  origem: z.enum(['ordem_servico', 'pdv']),
  origemId: zTexto(60),
});
export const zEstornar = z.object({
  lancamentoId: zUuid,
  numero: z.coerce.number().int().min(1),
  /** Caixa aberto de hoje (devolução, quando o caixa do pagamento já fechou) */
  sessaoId: zUuid.nullish(),
  /** Categoria de despesa da devolução */
  categoriaId: zUuid.nullish(),
  observacao: zTexto(500),
});
export const zFiltroSessoes = z.object({
  de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  contaId: zUuid.optional(),
});

/** Meio de pagamento da NF-e (tPag) → grupo do resumo do caixa */
export const grupoDoMeio = (meio: string): GrupoMovCaixa => (meio === '01' ? 'dinheiro' : meio === '03' ? 'credito' : meio === '04' ? 'debito' : meio === '17' ? 'pix' : 'outros');

const n = (v: string | number | null | undefined) => Number(v ?? 0);
const r2 = (v: number) => Math.round(v * 100) / 100;

/* ---------------- Consultas ---------------- */

async function contaCaixa(trx: Trx, contaId: string) {
  const c = await trx.selectFrom('contasFinanceiras').select(['id', 'nome', 'ativo', 'frenteCaixa']).where('id', '=', contaId).executeTakeFirst();
  if (!c || !c.frenteCaixa) throw naoEncontrado('Caixa não encontrado');
  return c;
}

/** Pode abrir, operar e fechar este caixa? */
export async function podeOperar(trx: Trx, contaId: string, u: UsuarioCaixa) {
  if (u.perfil === 'administrador') return true;
  const vinculos = await trx.selectFrom('contaCaixaUsuarios').select('usuarioId').where('contaId', '=', contaId).execute();
  return !vinculos.length || vinculos.some((v) => v.usuarioId === u.id);
}

async function exigirOperador(trx: Trx, contaId: string, u: UsuarioCaixa) {
  if (!(await podeOperar(trx, contaId, u))) throw semPermissao('Seu usuário não está vinculado a este caixa');
}

/**
 * Sessão aberta (para operar): confere caixa e permissão. Trava a linha da sessão até o fim da transação:
 * 'compartilhada' (padrão) para lançar no caixa — vários lançamentos ao mesmo tempo, mas o fechamento espera;
 * 'exclusiva' no fechamento — espera os lançamentos em andamento e nenhum entra depois.
 */
export async function sessaoAberta(trx: Trx, sessaoId: string, u: UsuarioCaixa, trava: 'compartilhada' | 'exclusiva' = 'compartilhada') {
  const consulta = trx.selectFrom('caixaSessoes').selectAll().where('id', '=', sessaoId);
  const s = await (trava === 'exclusiva' ? consulta.forUpdate() : consulta.forShare()).executeTakeFirst();
  if (!s) throw naoEncontrado('Abertura de caixa não encontrada');
  if (s.fechadaEm) throw conflito('Este caixa já foi fechado. Abra o caixa novamente para continuar.');
  await exigirOperador(trx, s.contaId, u);
  return s;
}

type MovResumo = { tipo: TipoMovCaixa; grupo: GrupoMovCaixa; valor: string | number };

/** Totais de uma sessão: entradas por forma e a gaveta (só dinheiro) */
export function resumoDe(valorInicial: number, movs: MovResumo[]) {
  const soma = (f: (m: MovResumo) => boolean) => r2(movs.filter(f).reduce((t, m) => t + n(m.valor), 0));
  const entrada = (m: MovResumo) => m.tipo === 'venda' || m.tipo === 'recebimento';
  const porGrupo = Object.fromEntries(GRUPOS.map((g) => [g, soma((m) => entrada(m) && m.grupo === g)])) as Record<GrupoMovCaixa, number>;
  const vendas = Object.fromEntries(GRUPOS.map((g) => [g, soma((m) => m.tipo === 'venda' && m.grupo === g)])) as Record<GrupoMovCaixa, number>;
  const recebimentos = Object.fromEntries(GRUPOS.map((g) => [g, soma((m) => m.tipo === 'recebimento' && m.grupo === g)])) as Record<GrupoMovCaixa, number>;
  const suprimentos = soma((m) => m.tipo === 'suprimento');
  const sangrias = soma((m) => m.tipo === 'sangria');
  // Devolução de pagamento (estorno com o caixa do pagamento já fechado): sai deste caixa
  const devolucoes = Object.fromEntries(GRUPOS.map((g) => [g, soma((m) => m.tipo === 'devolucao' && m.grupo === g)])) as Record<GrupoMovCaixa, number>;
  // Faturado a prazo: só informativo (não entra na gaveta, no total nem na conferência)
  const totalAPrazo = soma((m) => m.tipo === 'a_prazo');
  const totalVendas = r2(GRUPOS.reduce((t, g) => t + vendas[g], 0));
  const totalRecebimentos = r2(GRUPOS.reduce((t, g) => t + recebimentos[g], 0));
  return {
    saldoInicial: valorInicial,
    suprimentos,
    sangrias,
    devolucoes,
    totalDevolucoes: r2(GRUPOS.reduce((t, g) => t + devolucoes[g], 0)),
    vendas,
    totalVendas,
    recebimentos,
    totalRecebimentos,
    totalAPrazo,
    /** Tudo o que foi faturado na sessão: recebido agora + a prazo */
    totalFaturado: r2(totalVendas + totalRecebimentos + totalAPrazo),
    porGrupo,
    gaveta: r2(valorInicial + suprimentos + porGrupo.dinheiro - sangrias - devolucoes.dinheiro),
    /** Total do caixa: saldo inicial + entradas (todas as formas) + suprimentos − sangrias − devoluções */
    total: r2(
      valorInicial +
        GRUPOS.reduce((t, g) => t + porGrupo[g] - devolucoes[g], 0) +
        suprimentos -
        sangrias,
    ),
  };
}

async function movimentosDe(trx: Trx, sessaoIds: string[]) {
  if (!sessaoIds.length) return [];
  return trx
    .selectFrom('caixaMovimentos as m')
    .leftJoin('usuarios as u', 'u.id', 'm.criadoPor')
    .leftJoin('formasPagamento as f', 'f.id', 'm.formaPagamentoId')
    .leftJoin('contasFinanceiras as c', 'c.id', 'm.contaId')
    // Parcela do movimento (a prazo: o vencimento)
    .leftJoin('lancamentoParcelas as p', (j) => j.onRef('p.lancamentoId', '=', 'm.lancamentoId').onRef('p.numero', '=', 'm.parcelaNumero'))
    .select([
      'm.id',
      'm.sessaoId',
      'm.parcelaNumero',
      'p.vencimento',
      'm.data',
      'm.tipo',
      'm.grupo',
      'm.descricao',
      'm.observacao',
      'm.valor',
      'm.formaPagamentoId',
      'f.nome as formaNome',
      'm.contaId',
      'c.nome as contaNome',
      'm.origem',
      'm.origemId',
      'm.lancamentoId',
      'u.nome as responsavel',
    ])
    .where('m.sessaoId', 'in', sessaoIds)
    .orderBy('m.data')
    .orderBy('m.codigo')
    .execute();
}

// Movimento sem forma do cadastro (ex.: venda do PDV): nome pelo grupo
const ROTULO_GRUPO: Record<GrupoMovCaixa, string> = { dinheiro: 'Dinheiro', credito: 'Cartão de crédito', debito: 'Cartão de débito', pix: 'Pix', outros: 'Outros' };

const paraMovimento = (m: Awaited<ReturnType<typeof movimentosDe>>[number]) => ({
  id: m.id,
  data: m.data,
  tipo: m.tipo,
  grupo: m.grupo,
  forma: m.formaNome ?? ROTULO_GRUPO[m.grupo],
  formaPagamentoId: m.formaPagamentoId,
  descricao: m.descricao,
  observacao: m.observacao,
  valor: n(m.valor),
  conta: m.contaNome ?? null,
  origem: m.origem,
  origemId: m.origemId,
  lancamentoId: m.lancamentoId,
  parcelaNumero: m.parcelaNumero,
  vencimento: m.vencimento ?? null,
  responsavel: m.responsavel ?? '',
});

async function sessoesCompletas(trx: Trx, sessoes: { id: string }[]) {
  if (!sessoes.length) return [];
  const linhas = await trx
    .selectFrom('caixaSessoes as s')
    .innerJoin('contasFinanceiras as c', 'c.id', 's.contaId')
    .leftJoin('usuarios as ua', 'ua.id', 's.abertaPor')
    .leftJoin('usuarios as uf', 'uf.id', 's.fechadaPor')
    .select(['s.id', 's.codigo', 's.contaId', 'c.nome as caixa', 's.abertaEm', 'ua.nome as abertaPor', 's.valorInicial', 's.fechadaEm', 'uf.nome as fechadaPor', 's.conferido', 's.sistema', 's.deixado', 's.conferencia'])
    .where(
      's.id',
      'in',
      sessoes.map((s) => s.id),
    )
    .orderBy('s.abertaEm', 'desc')
    .execute();
  const movs = await movimentosDe(
    trx,
    linhas.map((l) => l.id),
  );
  return linhas.map((l) => {
    const meus = movs.filter((m) => m.sessaoId === l.id);
    const resumo = resumoDe(n(l.valorInicial), meus);
    return {
      id: l.id,
      codigo: Number(l.codigo),
      contaId: l.contaId,
      caixa: l.caixa,
      abertaEm: l.abertaEm,
      abertaPor: l.abertaPor ?? '',
      /** Valor contado na gaveta ao abrir */
      valorAbertura: n(meus.find((m) => m.tipo === 'abertura')?.valor ?? l.valorInicial),
      fechadaEm: l.fechadaEm,
      fechadaPor: l.fechadaPor ?? '',
      aberta: !l.fechadaEm,
      conferido: l.conferido === null ? null : n(l.conferido),
      // Aberta: o sistema é o saldo atual da gaveta
      sistema: l.fechadaEm ? n(l.sistema) : resumo.gaveta,
      /** Dinheiro deixado na gaveta no fechamento (base da próxima abertura) */
      deixado: l.deixado === null ? null : n(l.deixado),
      /** Conferência por forma feita no fechamento */
      conferencia: l.conferencia,
      resumo,
      movimentos: meus.map(paraMovimento),
    };
  });
}

export async function obterSessao(trx: Trx, id: string) {
  const [s] = await sessoesCompletas(trx, [{ id }]);
  if (!s) throw naoEncontrado('Abertura de caixa não encontrada');
  return s;
}

export async function listarSessoes(trx: Trx, f: z.infer<typeof zFiltroSessoes>) {
  const ids = await trx
    .selectFrom('caixaSessoes')
    .select('id')
    .$if(!!f.contaId, (q) => q.where('contaId', '=', f.contaId!))
    .$if(!!f.de, (q) => q.where(sql<string>`(aberta_em at time zone 'America/Sao_Paulo')::date`, '>=', f.de!))
    .$if(!!f.ate, (q) => q.where(sql<string>`(aberta_em at time zone 'America/Sao_Paulo')::date`, '<=', f.ate!))
    .execute();
  return (await sessoesCompletas(trx, ids)).map(({ movimentos: _m, ...s }) => s);
}

/** Valor na gaveta no último fechamento do caixa */
/** Último fechamento do caixa: o que ficou na gaveta, quando e por quem (null: o caixa nunca foi fechado) */
async function fechamentoAnterior(trx: Trx, contaId: string) {
  const s = await trx
    .selectFrom('caixaSessoes as s')
    .leftJoin('usuarios as uf', 'uf.id', 's.fechadaPor')
    .select(['s.conferido', 's.deixado', 's.fechadaEm', 'uf.nome as fechadaPor'])
    .where('s.contaId', '=', contaId)
    .where('s.fechadaEm', 'is not', null)
    .orderBy('s.fechadaEm', 'desc')
    .executeTakeFirst();
  if (!s) return null;
  // O que ficou na gaveta (fechamentos antigos, sem esse dado: o conferido)
  return { valor: n(s.deixado ?? s.conferido), em: s.fechadaEm!, por: s.fechadaPor ?? '' };
}
const ultimoFechamento = async (trx: Trx, contaId: string) => (await fechamentoAnterior(trx, contaId))?.valor ?? 0;

/** Caixas da empresa com a situação de cada um (aberto/fechado) e se o usuário pode operá-lo */
export async function estadoCaixas(trx: Trx, u: UsuarioCaixa) {
  const contas = await trx.selectFrom('contasFinanceiras').select(['id', 'nome', 'sistema']).where('frenteCaixa', '=', true).where('ativo', '=', true).orderBy(sql`sistema <> 'caixa'`).orderBy(sql`lower(nome)`).execute();
  const abertas = await trx.selectFrom('caixaSessoes').select('id').where('fechadaEm', 'is', null).execute();
  const sessoes = await sessoesCompletas(trx, abertas);
  const lista = [];
  for (const c of contas) {
    const s = sessoes.find((x) => x.contaId === c.id);
    // Fechado: o que ficou na gaveta e o último fechamento (quando e por quem), para a tela de abertura
    const anterior = s ? null : await fechamentoAnterior(trx, c.id);
    lista.push({
      contaId: c.id,
      nome: c.nome,
      permitido: await podeOperar(trx, c.id, u),
      valorGaveta: s ? s.resumo.gaveta : (anterior?.valor ?? 0),
      ultimoFechamento: anterior && { em: anterior.em, por: anterior.por },
      sessao: s ? (({ movimentos: _m, ...x }) => x)(s) : null,
    });
  }
  return lista;
}

/* ---------------- Ações ---------------- */

async function inserirMov(
  trx: Trx,
  m: { sessaoId: string; tipo: TipoMovCaixa; descricao: string; valor: number; grupo?: GrupoMovCaixa; observacao?: string } & Partial<{
    formaPagamentoId: string | null;
    contaId: string | null;
    origem: 'manual' | 'pdv' | 'ordem_servico';
    origemId: string;
    lancamentoId: string | null;
    parcelaNumero: number | null;
    estornoLancamentoId: string | null;
  }>,
) {
  return trx.insertInto('caixaMovimentos').values(m).returning('id').executeTakeFirstOrThrow();
}

/**
 * Suprimento: dinheiro sai da conta escolhida (cofre) e entra na gaveta; sangria: o contrário.
 * Vira transferência entre as contas (aparece no extrato e no saldo das contas, fora da DRE).
 */
/**
 * Dia do caixa ("aaaa-mm-dd"): data da abertura. O que entra num caixa reaberto de outro dia (venda esquecida,
 * forma corrigida, quebra do novo fechamento) sai com a data daquele caixa, não com a de hoje.
 */
async function diaDoCaixa(trx: Trx, sessaoId: string) {
  const r = await trx
    .selectFrom('caixaSessoes')
    .select(sql<string>`(aberta_em at time zone 'America/Sao_Paulo')::date::text`.as('dia'))
    .where('id', '=', sessaoId)
    .executeTakeFirstOrThrow();
  return r.dia;
}

/** Há abertura deste caixa depois desta? (comparado no banco, com a precisão dele) */
async function temAberturaPosterior(trx: Trx, sessaoId: string) {
  const r = await trx
    .selectFrom('caixaSessoes as s')
    .innerJoin('caixaSessoes as atual', 'atual.contaId', 's.contaId')
    .select('s.id')
    .where('atual.id', '=', sessaoId)
    .where('s.id', '<>', sessaoId)
    .whereRef('s.abertaEm', '>', 'atual.abertaEm')
    .executeTakeFirst();
  return !!r;
}

async function movGaveta(
  trx: Trx,
  sessao: { id: string; contaId: string },
  tipo: 'suprimento' | 'sangria',
  valor: number,
  contaId: string | null,
  observacao: string,
) {
  const descricao = tipo === 'suprimento' ? 'Suprimento de caixa' : 'Sangria de caixa';
  const m = await inserirMov(trx, { sessaoId: sessao.id, tipo, descricao, valor, observacao, contaId });
  if (!contaId || contaId === sessao.contaId || valor <= 0) return m.id;
  const conta = await trx.selectFrom('contasFinanceiras').select(['id', 'tipo']).where('id', '=', contaId).executeTakeFirst();
  if (!conta) throw requisicaoInvalida('Conta não encontrada', { contaId: 'Escolha da lista' });
  if (conta.tipo === 'cartao') throw requisicaoInvalida('Escolha uma conta que não seja cartão de crédito', { contaId: 'Escolha outra conta' });
  await trx
    .insertInto('transferencias')
    .values({
      data: await diaDoCaixa(trx, sessao.id),
      contaOrigemId: tipo === 'suprimento' ? contaId : sessao.contaId,
      contaDestinoId: tipo === 'suprimento' ? sessao.contaId : contaId,
      valor,
      descricao,
      observacao,
      caixaMovimentoId: m.id,
    })
    .execute();
  return m.id;
}

/** Conta do suprimento/sangria (Financeiro → Contas padrão; sem escolha: o Cofre) */
const contaDoCaixa = (trx: Trx, tipo: 'suprimento' | 'sangria') => contaDaOperacao(trx, tipo);

export async function abrirCaixa(trx: Trx, d: z.infer<typeof zAbrir>, u: UsuarioCaixa) {
  const conta = await contaCaixa(trx, d.contaId);
  if (!conta.ativo) throw requisicaoInvalida('Este caixa está inativo');
  await exigirOperador(trx, conta.id, u);
  const aberta = await trx.selectFrom('caixaSessoes').select('id').where('contaId', '=', conta.id).where('fechadaEm', 'is', null).executeTakeFirst();
  if (aberta) throw conflito('Este caixa já está aberto');
  const anterior = await ultimoFechamento(trx, conta.id);
  const s = await trx.insertInto('caixaSessoes').values({ contaId: conta.id, abertaPor: u.id, valorInicial: anterior }).returning('id').executeTakeFirstOrThrow();
  // O movimento de abertura guarda o valor contado na gaveta; o saldo inicial (resumo) é o último fechamento
  await inserirMov(trx, { sessaoId: s.id, tipo: 'abertura', descricao: 'Abertura de caixa', valor: d.valor });
  // Gaveta diferente do último fechamento: suprimento (a mais) ou sangria (a menos), com a conta das Contas padrão (Cofre)
  const diferenca = r2(d.valor - anterior);
  const cofre = await contaDoCaixa(trx, diferenca > 0 ? 'suprimento' : 'sangria');
  const sessao = { id: s.id, contaId: conta.id };
  if (diferenca > 0) await movGaveta(trx, sessao, 'suprimento', diferenca, cofre, 'Suprimento automático na abertura');
  if (diferenca < 0) await movGaveta(trx, sessao, 'sangria', -diferenca, cofre, 'Sangria automática na abertura');
  return obterSessao(trx, s.id);
}

export async function suprimento(trx: Trx, sessaoId: string, d: z.infer<typeof zMovimentoGaveta>, u: UsuarioCaixa) {
  const s = await sessaoAberta(trx, sessaoId, u);
  await movGaveta(trx, s, 'suprimento', d.valor, d.contaId ?? (await contaDoCaixa(trx, 'suprimento')), d.observacao);
  return obterSessao(trx, sessaoId);
}

export async function sangria(trx: Trx, sessaoId: string, d: z.infer<typeof zMovimentoGaveta>, u: UsuarioCaixa) {
  const s = await sessaoAberta(trx, sessaoId, u);
  const atual = await obterSessao(trx, sessaoId);
  if (d.valor > atual.resumo.gaveta + 0.001) throw requisicaoInvalida(`O valor não pode ser maior que o saldo da gaveta (R$ ${atual.resumo.gaveta.toFixed(2).replace('.', ',')})`, { valor: 'Maior que o saldo da gaveta' });
  await movGaveta(trx, s, 'sangria', d.valor, d.contaId ?? (await contaDoCaixa(trx, 'sangria')), d.observacao);
  return obterSessao(trx, sessaoId);
}

/** Uma linha da conferência: forma de pagamento (ou o dinheiro da gaveta) com o valor esperado */
interface LinhaSistema {
  chave: string;
  nome: string;
  sistema: number;
  dinheiro: boolean;
  forma: { id: string | null; meioNfe: string; contaFinanceiraId: string | null };
}

const MEIO_DO_GRUPO: Record<GrupoMovCaixa, string> = { dinheiro: '01', credito: '03', debito: '04', pix: '17', outros: '99' };

/**
 * Linhas da conferência do fechamento: o dinheiro da gaveta (sempre, com o esperado na gaveta) e cada outra
 * forma que teve movimento (entradas − devoluções). Venda sem forma do cadastro (PDV) entra pelo grupo.
 */
export async function linhasConferencia(trx: Trx, sessaoId: string): Promise<LinhaSistema[]> {
  const s = await obterSessao(trx, sessaoId);
  const ids = [...new Set(s.movimentos.map((m) => m.formaPagamentoId).filter((x): x is string => !!x))];
  const formas = ids.length ? await trx.selectFrom('formasPagamento').select(['id', 'nome', 'meioNfe', 'contaFinanceiraId']).where('id', 'in', ids).execute() : [];
  const linhas: LinhaSistema[] = [{ chave: 'dinheiro', nome: 'Dinheiro (gaveta)', sistema: s.resumo.gaveta, dinheiro: true, forma: { id: null, meioNfe: '01', contaFinanceiraId: null } }];
  for (const m of s.movimentos) {
    if (m.grupo === 'dinheiro') continue;
    const sinal = m.tipo === 'venda' || m.tipo === 'recebimento' ? 1 : m.tipo === 'devolucao' ? -1 : 0;
    if (!sinal) continue;
    const forma = formas.find((f) => f.id === m.formaPagamentoId);
    const chave = forma ? forma.id : `grupo:${m.grupo}`;
    let l = linhas.find((x) => x.chave === chave);
    if (!l) {
      l = { chave, nome: forma?.nome ?? ROTULO_GRUPO[m.grupo], sistema: 0, dinheiro: false, forma: forma ?? { id: null, meioNfe: MEIO_DO_GRUPO[m.grupo], contaFinanceiraId: null } };
      linhas.push(l);
    }
    l.sistema = r2(l.sistema + sinal * m.valor);
  }
  return linhas;
}

/**
 * Valor que precisa ficar na gaveta ao fechar de novo um caixa reaberto que já tem aberturas depois dele
 * (o que ficou no fechamento original); null = livre.
 */
export async function deixadoTravado(trx: Trx, sessaoId: string) {
  if (!(await temAberturaPosterior(trx, sessaoId))) return null;
  const { ajustes } = await trx.selectFrom('caixaSessoes').select('ajustes').where('id', '=', sessaoId).executeTakeFirstOrThrow();
  return typeof ajustes.deixadoAnterior === 'number' ? ajustes.deixadoAnterior : null;
}

/** Categoria da operação automática (quebra/sobra de caixa), configurável nas categorias padrão */
async function categoriaDaOperacao(trx: Trx, operacao: 'quebra-caixa' | 'sobra-caixa') {
  const c = await trx.selectFrom('categoriasPadrao').select('categoriaId').where('operacao', '=', operacao).executeTakeFirst();
  if (!c?.categoriaId)
    throw requisicaoInvalida(`Defina a categoria de "${operacao === 'quebra-caixa' ? 'Quebra de caixa' : 'Sobra de caixa'}" em Financeiro → Categorias (categorias padrão)`);
  return c.categoriaId;
}

/**
 * Fecha o caixa com a conferência por forma:
 *  - diferença de cada forma vira lançamento já pago na conta da forma (falta: despesa "Quebra de caixa";
 *    sobra: receita "Sobra de caixa");
 *  - o dinheiro conferido além do que fica na gaveta sai para o Cofre (sangria do fechamento);
 *  - guarda a conferência, o que ficou na gaveta (base da próxima abertura) e os ajustes (Reabrir desfaz).
 */
export async function fecharCaixa(trx: Trx, sessaoId: string, d: z.infer<typeof zFechar>, u: UsuarioCaixa) {
  // Trava exclusiva: as vendas em andamento terminam antes e nenhuma entra durante a conferência
  const sessao = await sessaoAberta(trx, sessaoId, u, 'exclusiva');
  const linhas = await linhasConferencia(trx, sessaoId);
  const informado = new Map(d.conferencia.map((c) => [c.chave, c.conferido]));
  if (d.conferido !== undefined && !informado.has('dinheiro')) informado.set('dinheiro', d.conferido);
  const conferencia = linhas.map((l) => {
    const conferido = r2(informado.get(l.chave) ?? l.sistema);
    return { ...l, conferido, diferenca: r2(conferido - l.sistema) };
  });
  const dinheiro = conferencia.find((l) => l.dinheiro)!;
  // Caixa reaberto com aberturas depois dele: o que fica na gaveta não muda (a abertura seguinte partiu dele)
  const travado = await deixadoTravado(trx, sessaoId);
  if (travado !== null && dinheiro.conferido + 0.001 < travado)
    throw requisicaoInvalida(
      `Este caixa já tem aberturas depois dele, que começaram com R$ ${travado.toFixed(2).replace('.', ',')} na gaveta. O dinheiro conferido precisa cobrir esse valor.`,
      { deixar: 'Valor travado' },
    );
  const deixar = travado ?? r2(d.deixar ?? dinheiro.conferido);
  if (deixar > dinheiro.conferido + 0.001)
    throw requisicaoInvalida(`O valor deixado na gaveta não pode passar do dinheiro conferido (R$ ${dinheiro.conferido.toFixed(2).replace('.', ',')})`, { deixar: 'Maior que o dinheiro conferido' });

  const caixa = await trx.selectFrom('contasFinanceiras').select('nome').where('id', '=', sessao.contaId).executeTakeFirstOrThrow();
  // Quebra/sobra com a data do caixa (num caixa reaberto de outro dia, a data daquele dia)
  const hoje = await diaDoCaixa(trx, sessaoId);
  const lancamentos: string[] = [];
  for (const l of conferencia) {
    if (Math.abs(l.diferenca) < 0.005) continue;
    const falta = l.diferenca < 0;
    const valor = Math.abs(l.diferenca);
    const contaId = l.dinheiro ? sessao.contaId : await contaDoPagamento(trx, l.forma, sessao.contaId);
    const lanc = await salvarLancamento(
      trx,
      null,
      zLancamento.parse({
        tipo: falta ? 'despesa' : 'receita',
        competencia: hoje,
        descricao: `${falta ? 'Quebra de caixa' : 'Sobra de caixa'} - ${l.nome} (${caixa.nome})`,
        valor,
        categoriaId: await categoriaDaOperacao(trx, falta ? 'quebra-caixa' : 'sobra-caixa'),
        formaPagamento: l.forma.id,
        origem: 'caixa',
        observacoes: `Conferência do fechamento: sistema R$ ${l.sistema.toFixed(2)}, conferido R$ ${l.conferido.toFixed(2)}`,
        parcelas: [{ numero: 1, vencimento: hoje, valor, forma: l.forma.id, baixas: [{ data: hoje, valor, contaId, forma: l.forma.id }] }],
      }),
    );
    lancamentos.push(lanc.id);
  }

  // Dinheiro conferido além do que fica na gaveta: sai para o Cofre (sangria do fechamento)
  const movimentos: string[] = [];
  const retirada = r2(dinheiro.conferido - deixar);
  if (retirada > 0) movimentos.push(await movGaveta(trx, sessao, 'sangria', retirada, await contaDoCaixa(trx, 'sangria'), 'Retirada no fechamento do caixa'));

  await trx
    .updateTable('caixaSessoes')
    .set({
      fechadaEm: new Date(),
      fechadaPor: u.id,
      conferido: dinheiro.conferido,
      sistema: dinheiro.sistema,
      deixado: deixar,
      conferencia: JSON.stringify(conferencia.map(({ chave, nome, sistema, conferido, diferenca }) => ({ chave, nome, sistema, conferido, diferenca }))),
      ajustes: JSON.stringify({ lancamentos, movimentos }),
    })
    .where('id', '=', sessaoId)
    .execute();
  return obterSessao(trx, sessaoId);
}

/**
 * Reabre um caixa fechado (só administrador): qualquer abertura, desde que o caixa não esteja aberto agora.
 * Apaga o fechamento (conferido e sistema); os movimentos ficam como estavam.
 */
export async function reabrirCaixa(trx: Trx, sessaoId: string, u: UsuarioCaixa) {
  if (u.perfil !== 'administrador') throw semPermissao('Só o administrador pode reabrir um caixa');
  const s = await trx.selectFrom('caixaSessoes').select(['id', 'contaId', 'fechadaEm']).where('id', '=', sessaoId).executeTakeFirst();
  if (!s) throw naoEncontrado('Abertura de caixa não encontrada');
  if (!s.fechadaEm) throw conflito('Este caixa já está aberto');
  const aberta = await trx.selectFrom('caixaSessoes').select('id').where('contaId', '=', s.contaId).where('fechadaEm', 'is', null).executeTakeFirst();
  if (aberta) throw conflito('Este caixa está aberto. Feche-o antes de reabrir outra abertura.');
  // Desfaz o que o fechamento gerou: lançamentos de quebra/sobra e a retirada para o Cofre (a transferência sai junto)
  const { ajustes, deixado, conferido } = await trx.selectFrom('caixaSessoes').select(['ajustes', 'deixado', 'conferido']).where('id', '=', sessaoId).executeTakeFirstOrThrow();
  if (ajustes.lancamentos?.length) await excluirLancamentos(trx, ajustes.lancamentos);
  if (ajustes.movimentos?.length) await trx.deleteFrom('caixaMovimentos').where('id', 'in', ajustes.movimentos).execute();
  await trx
    .updateTable('caixaSessoes')
    // Guarda o que tinha ficado na gaveta: se houver aberturas depois, o novo fechamento mantém esse valor
    .set({ fechadaEm: null, fechadaPor: null, conferido: null, sistema: null, deixado: null, conferencia: '[]', ajustes: JSON.stringify({ deixadoAnterior: n(deixado ?? conferido) }) })
    .where('id', '=', sessaoId)
    .execute();
  return obterSessao(trx, sessaoId);
}

/** Venda do PDV paga no caixa */
export async function registrarVenda(trx: Trx, sessaoId: string, d: z.infer<typeof zVenda>, u: UsuarioCaixa) {
  await sessaoAberta(trx, sessaoId, u);
  let grupo = d.grupo;
  if (d.formaPagamentoId) {
    const forma = await trx.selectFrom('formasPagamento').select(['meioNfe']).where('id', '=', d.formaPagamentoId).executeTakeFirst();
    if (!forma) throw requisicaoInvalida('Forma de pagamento não encontrada', { formaPagamentoId: 'Escolha da lista' });
    grupo = grupoDoMeio(forma.meioNfe);
  }
  if (!grupo) throw requisicaoInvalida('Informe a forma de pagamento', { formaPagamentoId: 'Campo obrigatório' });
  const m = await inserirMov(trx, {
    sessaoId,
    tipo: 'venda',
    descricao: d.descricao,
    valor: d.valor,
    grupo,
    formaPagamentoId: d.formaPagamentoId ?? null,
    observacao: d.observacao,
    origem: 'pdv',
    origemId: d.origemId,
  });
  return { id: m.id };
}

/* ---------------- Pagamentos da OS (entradas, faturamento, estorno, desfaturar) ---------------- */

const hojeBr = sql<string>`(now() at time zone 'America/Sao_Paulo')::date::text`;

/** Valor e parcelamento do lançamento = soma/quantidade das parcelas (as parcelas mudaram) */
async function recalcular(trx: Trx, lancamentoId: string) {
  const ps = await trx.selectFrom('lancamentoParcelas').select(['valor']).where('lancamentoId', '=', lancamentoId).execute();
  if (!ps.length) {
    await trx.deleteFrom('lancamentos').where('id', '=', lancamentoId).execute();
    return null;
  }
  const valor = r2(ps.reduce((t, p) => t + n(p.valor), 0));
  await trx.updateTable('lancamentos').set({ valor, parcelamento: ps.length > 1 ? ps.length : 0 }).where('id', '=', lancamentoId).execute();
  return lancamentoId;
}

/** Conta onde cai o pagamento: dinheiro na gaveta do caixa; as demais formas na conta da forma (ou na padrão) */
async function contaDoPagamento(trx: Trx, forma: { meioNfe: string; contaFinanceiraId: string | null }, contaCaixa: string) {
  if (grupoDoMeio(forma.meioNfe) === 'dinheiro') return contaCaixa;
  const conta = forma.contaFinanceiraId ?? (await contaDaOperacao(trx, 'recebimentos'));
  if (!conta) throw requisicaoInvalida('Defina a conta padrão em Financeiro → Contas financeiras');
  return conta;
}

/**
 * Recebe pagamentos da OS no caixa aberto: cria a conta a receber no 1º recebimento ou acrescenta as
 * parcelas novas na que já existe (as pagas antes ficam como estão). À vista: baixa e recebimento no caixa.
 */
/**
 * `conferido`: quem chama já conferiu a sessão aberta, a categoria de receita e as formas (ex.: venda do PDV) —
 * evita repetir as consultas (cada ida e volta ao banco conta no tempo da venda).
 */
export async function receber(
  trx: Trx,
  sessaoId: string,
  d: z.infer<typeof zReceber>,
  u: UsuarioCaixa,
  conferido?: { sessao: { contaId: string }; dia: string; formas: { id: string; meioNfe: string; contaFinanceiraId: string | null }[] },
) {
  const sessao = conferido?.sessao ?? (await sessaoAberta(trx, sessaoId, u));
  const c = d.cabecalho;
  let formas = conferido?.formas;
  if (!formas) {
    const cat = await trx.selectFrom('categoriasFinanceiras').select(['tipo', 'paiId']).where('id', '=', c.categoriaId).executeTakeFirst();
    if (!cat || cat.tipo !== 'receita' || !cat.paiId) throw requisicaoInvalida('Escolha uma categoria de receita', { categoriaId: 'Escolha da lista' });
    const formaIds = [...new Set(d.pagamentos.map((p) => p.forma))];
    formas = await trx.selectFrom('formasPagamento').select(['id', 'meioNfe', 'contaFinanceiraId']).where('id', 'in', formaIds).execute();
    if (formas.length !== formaIds.length) throw requisicaoInvalida('Forma de pagamento não encontrada', { formaPagamento: 'Escolha da lista' });
  }

  let lancamentoId = d.lancamentoId ?? null;
  if (lancamentoId) {
    const l = await trx.selectFrom('lancamentos').select(['id', 'tipo']).where('id', '=', lancamentoId).executeTakeFirst();
    if (!l || l.tipo !== 'receita') throw naoEncontrado('Conta a receber da ordem de serviço não encontrada');
    await trx
      .updateTable('lancamentos')
      .set({ descricao: c.descricao, pessoaId: c.pessoaId ?? null, categoriaId: c.categoriaId, centroId: c.centroId ?? null, competencia: c.competencia, codigoReferencia: c.codigoReferencia })
      .where('id', '=', lancamentoId)
      .execute();
  } else {
    const r = await trx
      .insertInto('lancamentos')
      .values({
        tipo: 'receita',
        pessoaId: c.pessoaId ?? null,
        competencia: c.competencia,
        descricao: c.descricao,
        // Valor = soma das parcelas (recalculado no fim)
        valor: r2(d.pagamentos.reduce((t, pg) => t + pg.parcelas.reduce((x, y) => x + y.valor, 0), 0)),
        categoriaId: c.categoriaId,
        centroId: c.centroId ?? null,
        codigoReferencia: c.codigoReferencia,
        formaPagamentoId: d.pagamentos[0].forma,
        contaId: null,
        anexos: '[]',
        origem: d.origem,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    lancamentoId = r.id;
  }

  // Conta a receber nova começa da parcela 1 (sem consultar)
  let numero = 0;
  if (d.lancamentoId) {
    const ultimo = await trx.selectFrom('lancamentoParcelas').select((eb) => eb.fn.max('numero').as('n')).where('lancamentoId', '=', lancamentoId).executeTakeFirst();
    numero = Number(ultimo?.n ?? 0);
  }
  // Recebido agora = no dia do caixa (num caixa reaberto de outro dia, a data daquele caixa)
  const diaRecebimento = conferido?.dia ?? (await diaDoCaixa(trx, sessaoId));
  // Conta onde cai cada forma recebida agora (a padrão é consultada uma vez só)
  const contaDaForma = new Map<string, string>();
  for (const pg of d.pagamentos) {
    if (!pg.aVista || contaDaForma.has(pg.forma)) continue;
    contaDaForma.set(pg.forma, await contaDoPagamento(trx, formas.find((f) => f.id === pg.forma)!, sessao.contaId));
  }

  // Tudo em lote: as parcelas numa inserção, depois as baixas e os movimentos do caixa (uma ida ao banco cada)
  const linhas = d.pagamentos.flatMap((pg) => {
    const forma = formas.find((f) => f.id === pg.forma)!;
    return pg.parcelas.map((x) => ({ pg, forma, grupo: grupoDoMeio(forma.meioNfe), valor: x.valor, vencimento: x.vencimento, numero: ++numero }));
  });
  const parcelas = await trx
    .insertInto('lancamentoParcelas')
    .values(linhas.map((l) => ({ lancamentoId: lancamentoId!, numero: l.numero, vencimento: l.vencimento, previsao: l.vencimento, valor: l.valor, formaPagamentoId: l.forma.id, contaId: null, descricao: null, anexos: '[]', perda: 0 })))
    .returning(['id', 'numero'])
    .execute();
  const idDaParcela = new Map(parcelas.map((p) => [Number(p.numero), p.id]));
  // Recebido agora (à vista ou forma que gera quitado): baixa com a data de hoje, mesmo com vencimento futuro
  const pagas = linhas.filter((l) => l.pg.aVista);
  if (pagas.length)
    await trx
      .insertInto('parcelaBaixas')
      .values(pagas.map((l) => ({ parcelaId: idDaParcela.get(l.numero)!, data: diaRecebimento, valor: l.valor, contaId: contaDaForma.get(l.forma.id)!, formaPagamentoId: l.forma.id })))
      .execute();
  // No caixa: recebimento (entra no saldo) ou "a prazo" (só informativo, fora do saldo)
  await trx
    .insertInto('caixaMovimentos')
    .values(
      linhas.map((l) => ({
        sessaoId,
        tipo: (l.pg.aVista ? 'recebimento' : 'a_prazo') as TipoMovCaixa,
        descricao: c.descricao,
        valor: l.valor,
        grupo: l.grupo,
        formaPagamentoId: l.forma.id,
        origem: d.origem,
        origemId: d.origemId,
        lancamentoId,
        parcelaNumero: l.numero,
      })),
    )
    .execute();
  // Conta a receber nova já nasce com o valor e o parcelamento certos; a que já existia é recalculada
  if (d.lancamentoId) await recalcular(trx, lancamentoId!);
  else if (linhas.length > 1) await trx.updateTable('lancamentos').set({ parcelamento: linhas.length }).where('id', '=', lancamentoId!).execute();
  return { lancamentoId: lancamentoId!, sessaoId };
}

/**
 * Pagamentos recebidos de um lançamento (parcelas com baixa): de onde vieram (caixa, aberto ou fechado)
 * e se já foram devolvidos. Base da tela de pagamentos da OS e do estorno.
 */
export async function recebimentosDe(trx: Trx, lancamentoId: string) {
  const parcelas = await trx
    .selectFrom('lancamentoParcelas as p')
    .leftJoin('formasPagamento as f', 'f.id', 'p.formaPagamentoId')
    .select(['p.id', 'p.numero', 'p.valor', 'p.vencimento', 'p.formaPagamentoId', 'f.nome as formaNome'])
    .where('p.lancamentoId', '=', lancamentoId)
    .orderBy('p.numero')
    .execute();
  const baixas = parcelas.length
    ? await trx
        .selectFrom('parcelaBaixas')
        .select(['parcelaId', 'data', 'valor'])
        .where(
          'parcelaId',
          'in',
          parcelas.map((p) => p.id),
        )
        .execute()
    : [];
  const movs = await trx
    .selectFrom('caixaMovimentos as m')
    .innerJoin('caixaSessoes as s', 's.id', 'm.sessaoId')
    .innerJoin('contasFinanceiras as c', 'c.id', 's.contaId')
    .select(['m.tipo', 'm.parcelaNumero', 'm.data', 's.id as sessaoId', 's.fechadaEm', 'c.nome as caixa'])
    .where('m.lancamentoId', '=', lancamentoId)
    .where('m.tipo', 'in', ['recebimento', 'devolucao'])
    .execute();
  const pagos = [];
  let aberto = 0;
  for (const p of parcelas) {
    const minhas = baixas.filter((b) => b.parcelaId === p.id);
    const pago = r2(minhas.reduce((t, b) => t + n(b.valor), 0));
    if (pago <= 0) {
      aberto = r2(aberto + n(p.valor));
      continue;
    }
    if (pago < n(p.valor)) aberto = r2(aberto + n(p.valor) - pago);
    const rec = movs.find((m) => m.tipo === 'recebimento' && m.parcelaNumero === p.numero);
    const dev = movs.find((m) => m.tipo === 'devolucao' && m.parcelaNumero === p.numero);
    pagos.push({
      numero: p.numero,
      valor: pago,
      forma: p.formaNome ?? '',
      data: minhas.map((b) => b.data).sort()[0],
      /** Caixa em que entrou (null = baixa feita fora do caixa, em Contas a receber) */
      caixa: rec ? { nome: rec.caixa, aberto: !rec.fechadaEm, sessaoId: rec.sessaoId } : null,
      devolvido: dev ? { data: dev.data, caixa: dev.caixa } : null,
    });
  }
  return { pagos, aberto };
}

/**
 * Estorna um pagamento (parcela paga). Caixa do pagamento ainda aberto: o recebimento e a parcela saem.
 * Caixa fechado (ou baixa fora do caixa): devolução no caixa aberto de hoje, com uma despesa de hoje;
 * o recebimento original e o caixa conferido ficam como estão.
 */
export async function estornar(trx: Trx, d: z.infer<typeof zEstornar>, u: UsuarioCaixa) {
  const { pagos } = await recebimentosDe(trx, d.lancamentoId);
  const pg = pagos.find((p) => p.numero === d.numero);
  if (!pg) throw requisicaoInvalida('Este pagamento não foi encontrado (ou ainda não foi pago)');
  if (pg.devolvido) throw conflito('Este pagamento já foi devolvido');
  const parcela = await trx.selectFrom('lancamentoParcelas').select(['id', 'formaPagamentoId']).where('lancamentoId', '=', d.lancamentoId).where('numero', '=', d.numero).executeTakeFirstOrThrow();

  if (pg.caixa?.aberto) {
    const s = await trx.selectFrom('caixaSessoes').select(['contaId']).where('id', '=', pg.caixa.sessaoId).executeTakeFirstOrThrow();
    await exigirOperador(trx, s.contaId, u);
    await trx.deleteFrom('caixaMovimentos').where('lancamentoId', '=', d.lancamentoId).where('parcelaNumero', '=', d.numero).where('tipo', '=', 'recebimento').execute();
    await trx.deleteFrom('parcelaBaixas').where('parcelaId', '=', parcela.id).execute();
    await trx.deleteFrom('lancamentoParcelas').where('id', '=', parcela.id).execute();
    const restante = await recalcular(trx, d.lancamentoId);
    return { modo: 'removido' as const, lancamentoId: restante };
  }

  // Devolução: sai do caixa aberto de hoje, como despesa de hoje
  if (!d.sessaoId) throw requisicaoInvalida('O caixa deste pagamento já foi fechado: abra um caixa para registrar a devolução');
  const sessao = await sessaoAberta(trx, d.sessaoId, u);
  if (!d.categoriaId) throw requisicaoInvalida('Escolha a categoria de despesa da devolução', { categoriaId: 'Campo obrigatório' });
  const receita = await trx.selectFrom('lancamentos').select(['descricao', 'pessoaId']).where('id', '=', d.lancamentoId).executeTakeFirstOrThrow();
  const forma = parcela.formaPagamentoId ? await trx.selectFrom('formasPagamento').select(['id', 'meioNfe', 'contaFinanceiraId']).where('id', '=', parcela.formaPagamentoId).executeTakeFirst() : undefined;
  const grupo = forma ? grupoDoMeio(forma.meioNfe) : 'outros';
  const contaId = forma ? await contaDoPagamento(trx, forma, sessao.contaId) : sessao.contaId;
  const hoje = await diaDoCaixa(trx, sessao.id);
  const descricao = `Devolução - ${receita.descricao} (pagamento ${d.numero})`;
  const despesa = await salvarLancamento(
    trx,
    null,
    zLancamento.parse({
      tipo: 'despesa',
      fornecedorId: receita.pessoaId,
      competencia: hoje,
      descricao,
      valor: pg.valor,
      categoriaId: d.categoriaId,
      formaPagamento: forma?.id ?? null,
      origem: 'ordem_servico',
      observacoes: d.observacao,
      parcelas: [{ numero: 1, vencimento: hoje, valor: pg.valor, forma: forma?.id ?? null, baixas: [{ data: hoje, valor: pg.valor, contaId, forma: forma?.id ?? null }] }],
    }),
  );
  await inserirMov(trx, {
    sessaoId: sessao.id,
    tipo: 'devolucao',
    descricao,
    valor: pg.valor,
    grupo,
    observacao: d.observacao,
    formaPagamentoId: forma?.id ?? null,
    origem: 'ordem_servico',
    lancamentoId: d.lancamentoId,
    parcelaNumero: d.numero,
    estornoLancamentoId: despesa.id,
  });
  return { modo: 'devolucao' as const, lancamentoId: d.lancamentoId };
}

/**
 * Desfaturar a OS: tira da conta a receber o que ainda não foi pago (parcelas em aberto; parcial fica com o
 * valor pago). O que já foi recebido continua como entrada da OS. Sem nada pago, a conta a receber é excluída.
 */
export async function desfaturar(trx: Trx, lancamentoId: string) {
  const parcelas = await trx.selectFrom('lancamentoParcelas').select(['id', 'numero', 'valor']).where('lancamentoId', '=', lancamentoId).execute();
  if (!parcelas.length) throw naoEncontrado('Conta a receber da ordem de serviço não encontrada');
  // O registro "faturado a prazo" no caixa acompanha a parcela: sai junto ou fica com o valor que foi pago
  const aPrazo = trx.updateTable('caixaMovimentos').where('lancamentoId', '=', lancamentoId).where('tipo', '=', 'a_prazo');
  for (const p of parcelas) {
    const pago = r2((await trx.selectFrom('parcelaBaixas').select('valor').where('parcelaId', '=', p.id).execute()).reduce((t, b) => t + n(b.valor), 0));
    if (pago <= 0) {
      await trx.deleteFrom('caixaMovimentos').where('lancamentoId', '=', lancamentoId).where('tipo', '=', 'a_prazo').where('parcelaNumero', '=', p.numero).execute();
      await trx.deleteFrom('lancamentoParcelas').where('id', '=', p.id).execute();
    } else if (pago < n(p.valor)) {
      await aPrazo.set({ valor: pago }).where('parcelaNumero', '=', p.numero).execute();
      await trx.updateTable('lancamentoParcelas').set({ valor: pago }).where('id', '=', p.id).execute();
    }
  }
  return { lancamentoId: await recalcular(trx, lancamentoId) };
}
