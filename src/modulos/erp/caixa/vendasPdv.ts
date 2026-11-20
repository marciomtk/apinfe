import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zPaginacao, zTexto, zUuid } from '../../../core/http.js';
import { grupoDoMeio, receber, sessaoAberta, type UsuarioCaixa } from './caixa.js';

/*
 * Vendas da frente de caixa (PDV). Gravar a venda é uma transação só:
 *  - número da venda por empresa (sequência 'venda_pdv');
 *  - conta a receber (origem 'pdv', categoria da operação padrão "Frente de caixa", cliente da venda) com as
 *    parcelas de cada pagamento: à vista ou forma que "gera quitado" já entra recebida no caixa (dinheiro na
 *    gaveta, as demais na conta da forma); parcelado fica em aberto (registrado no caixa como "a prazo");
 *  - a venda com os itens, pagamentos, troco e o resto em `dados`.
 * O troco sai do dinheiro: a conta a receber fica com o total da venda.
 * O estoque continua sendo baixado pelo front (mesma regra da OS: kit nos componentes, ficha técnica nos insumos).
 */

const SEQUENCIA = 'venda_pdv';
const zValor = z.coerce
  .number()
  .min(0, 'Valor inválido')
  .max(1e11)
  .transform((v) => Math.round(v * 100) / 100);
const r2 = (v: number) => Math.round(v * 100) / 100;
const n = (v: string | number | null | undefined) => Number(v ?? 0);

const zComponente = z.object({ produtoId: zUuid, gradeId: zUuid.nullish(), quantidade: z.coerce.number().positive() });

export const zVendaPdv = z.object({
  /** Id gerado no front (a tela já mostra a venda com ele) */
  id: zUuid,
  itens: z
    .array(
      z.object({
        produtoId: zUuid,
        gradeId: zUuid.nullish(),
        nome: z.string().trim().min(1).max(300),
        quantidade: z.coerce.number().positive().max(9_999_999),
        valor: zValor,
        kit: z.array(zComponente).max(200).optional(),
      }),
    )
    .min(1, 'Inclua ao menos um produto na venda')
    .max(1000),
  desconto: zValor.default(0),
  acrescimo: zValor.default(0),
  total: zValor,
  pagamentos: z
    .array(z.object({ formaPagamentoId: zUuid, nome: zTexto(120), valor: zValor.refine((v) => v > 0, 'Valor do pagamento inválido'), parcelas: z.coerce.number().int().min(1).max(60).default(1) }))
    .min(1, 'Informe a forma de pagamento')
    .max(20),
  troco: zValor.default(0),
  clienteId: zUuid.nullish(),
  cliente: zTexto(200),
  documento: zTexto(30),
  vendedorId: zUuid.nullish(),
  vendedor: zTexto(120),
  responsavel: zTexto(120),
  observacao: zTexto(1000),
  /** Pré-venda que virou esta venda (só referência) */
  preVendaId: zTexto(60),
});
type VendaEntrada = z.infer<typeof zVendaPdv>;

export const zFiltroVendasPdv = zPaginacao.extend({
  sessaoId: zUuid.optional(),
  de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Número da venda ou nome do cliente */
  busca: z.string().trim().max(100).optional(),
});

type Linha = { id: string; numero: number; sessaoId: string; clienteId: string | null; total: string; nfce: string; receitaId: string | null; criadoEm: Date | string; dados: Record<string, unknown> };
const paraVenda = (l: Linha) => ({
  ...l.dados,
  id: l.id,
  numero: l.numero,
  sessaoId: l.sessaoId,
  clienteId: l.clienteId ?? undefined,
  total: n(l.total),
  nfce: l.nfce,
  receitaId: l.receitaId ?? undefined,
  data: new Date(l.criadoEm).toISOString(),
});
const colunas = ['id', 'numero', 'sessaoId', 'clienteId', 'total', 'nfce', 'receitaId', 'criadoEm', 'dados'] as const;

/** "aaaa-mm-dd" + dias */
function somarDias(dia: string, dias: number) {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}
/** "aaaa-mm-dd" + meses (dia que não existe no mês cai no último) */
function somarMeses(dia: string, meses: number) {
  const [a, m, d] = dia.split('-').map(Number);
  const alvo = new Date(Date.UTC(a, m - 1 + meses, 1, 12));
  const ultimo = new Date(Date.UTC(alvo.getUTCFullYear(), alvo.getUTCMonth() + 1, 0, 12)).getUTCDate();
  alvo.setUTCDate(Math.min(d, ultimo));
  return alvo.toISOString().slice(0, 10);
}
/** Divide em parcelas iguais em centavos; a diferença vai na 1ª */
function dividir(valor: number, partes: number) {
  const centavos = Math.round(valor * 100);
  const base = Math.floor(centavos / partes);
  return Array.from({ length: partes }, (_, i) => (base + (i === 0 ? centavos - base * partes : 0)) / 100);
}

/** Grava a venda do PDV no caixa aberto: número, conta a receber com os pagamentos e a venda */
export async function registrarVendaPdv(trx: Trx, sessaoId: string, d: VendaEntrada, u: UsuarioCaixa) {
  const sessao = await sessaoAberta(trx, sessaoId, u);

  // Conferências: itens − desconto + acréscimo = total; pagamentos − troco = total; troco só sai do dinheiro
  const subtotal = r2(d.itens.reduce((t, i) => t + i.valor * i.quantidade, 0));
  if (Math.abs(r2(subtotal - d.desconto + d.acrescimo) - d.total) > 0.05) throw requisicaoInvalida('O total da venda não confere com os itens, o desconto e o acréscimo.');
  const pago = r2(d.pagamentos.reduce((t, p) => t + p.valor, 0));
  if (Math.abs(r2(pago - d.troco) - d.total) > 0.009) throw requisicaoInvalida(pago < d.total ? `Falta pagar R$ ${(d.total - pago).toFixed(2).replace('.', ',')}.` : 'O valor pago passa do total da venda.');

  const formaIds = [...new Set(d.pagamentos.map((p) => p.formaPagamentoId))];
  const formas = await trx.selectFrom('formasPagamento').select(['id', 'nome', 'meioNfe', 'contaFinanceiraId', 'geraQuitado', 'prazoDias', 'maxParcelas']).where('id', 'in', formaIds).execute();
  if (formas.length !== formaIds.length) throw requisicaoInvalida('Forma de pagamento não encontrada', { formaPagamentoId: 'Escolha da lista' });
  const dinheiro = r2(d.pagamentos.filter((p) => grupoDoMeio(formas.find((f) => f.id === p.formaPagamentoId)!.meioNfe) === 'dinheiro').reduce((t, p) => t + p.valor, 0));
  if (d.troco > dinheiro + 0.009) throw requisicaoInvalida('Só o pagamento em dinheiro pode gerar troco.');

  // Categoria, número da venda, hoje e o dia do caixa numa ida só ao banco
  const { categoriaId, numero, hoje, diaCaixa } = await trx
    .selectNoFrom([
      sql<string | null>`(select p.categoria_id from categorias_padrao p join categorias_financeiras c on c.id = p.categoria_id
        where p.operacao = 'frente-de-caixa' and c.tipo = 'receita' and c.pai_id is not null)`.as('categoriaId'),
      sql<string>`proximo_numero(app_tenant_id(), ${SEQUENCIA})`.as('numero'),
      sql<string>`(now() at time zone 'America/Sao_Paulo')::date::text`.as('hoje'),
      sql<string>`(select (aberta_em at time zone 'America/Sao_Paulo')::date::text from caixa_sessoes where id = ${sessaoId})`.as('diaCaixa'),
    ])
    .executeTakeFirstOrThrow();
  if (!categoriaId) throw requisicaoInvalida('Defina a categoria de "Frente de caixa" em Financeiro → Categorias (categorias padrão)');

  // Pagamentos → parcelas da conta a receber (o troco sai do dinheiro)
  let troco = d.troco;
  const pagamentos = [];
  for (const p of d.pagamentos) {
    const forma = formas.find((f) => f.id === p.formaPagamentoId)!;
    let valor = p.valor;
    if (troco > 0 && grupoDoMeio(forma.meioNfe) === 'dinheiro') {
      const tira = Math.min(troco, valor);
      valor = r2(valor - tira);
      troco = r2(troco - tira);
    }
    if (valor <= 0) continue;
    const qtd = Math.min(p.parcelas, Math.max(1, forma.maxParcelas));
    const primeiro = somarDias(hoje, forma.prazoDias);
    pagamentos.push({
      forma: forma.id,
      // Recebido agora: à vista ou forma que "gera quitado" (as parcelas já nascem pagas)
      aVista: forma.geraQuitado || qtd <= 1,
      parcelas: dividir(valor, qtd).map((v, i) => ({ vencimento: somarMeses(primeiro, i), valor: v })),
    });
  }

  const descricao = `Venda PDV nº ${String(numero).padStart(6, '0')}`;
  const { lancamentoId } = await receber(
    trx,
    sessaoId,
    {
      lancamentoId: null,
      cabecalho: { descricao, pessoaId: d.clienteId ?? null, categoriaId, centroId: null, competencia: hoje, codigoReferencia: '' },
      pagamentos,
      origem: 'pdv',
      origemId: d.id,
    },
    u,
    { sessao, dia: diaCaixa, formas },
  );

  const { id, ...resto } = d;
  const dados = {
    ...resto,
    // Forma principal (a de maior valor): listas e telas antigas
    forma: grupoDoMeio(formas.find((f) => f.id === [...d.pagamentos].sort((a, b) => b.valor - a.valor)[0].formaPagamentoId)!.meioNfe),
    pagamentos: d.pagamentos.map((p) => ({ ...p, forma: grupoDoMeio(formas.find((f) => f.id === p.formaPagamentoId)!.meioNfe), nome: p.nome || formas.find((f) => f.id === p.formaPagamentoId)!.nome })),
    contaCaixaId: sessao.contaId,
  };
  const l = await trx
    .insertInto('vendasPdv')
    .values({ id, numero: Number(numero), sessaoId, clienteId: d.clienteId ?? null, total: d.total, receitaId: lancamentoId, dados: JSON.stringify(dados) })
    .returning(colunas)
    .executeTakeFirstOrThrow()
    .catch((e) => {
      // Mesma venda enviada duas vezes (id repetido): a transação inteira é desfeita
      if ((e as { code?: string }).code === '23505' && String((e as { constraint?: string }).constraint ?? '').startsWith('vendas_pdv_pkey')) throw conflito('Esta venda já foi gravada.');
      throw e;
    });
  return paraVenda(l as unknown as Linha);
}

/** Vendas do PDV, mais recentes primeiro (paginado) */
export async function listarVendasPdv(trx: Trx, f: z.infer<typeof zFiltroVendasPdv>) {
  let q = trx.selectFrom('vendasPdv');
  if (f.sessaoId) q = q.where('sessaoId', '=', f.sessaoId);
  if (f.de) q = q.where(sql<string>`(criado_em at time zone 'America/Sao_Paulo')::date`, '>=', f.de);
  if (f.ate) q = q.where(sql<string>`(criado_em at time zone 'America/Sao_Paulo')::date`, '<=', f.ate);
  if (f.busca) {
    const b = f.busca;
    q = /^\d+$/.test(b) ? q.where('numero', '=', Number(b)) : q.where(sql<string>`dados->>'cliente'`, 'ilike', `%${b.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
  }
  const { total } = await q.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
  const linhas = await q
    .select(colunas)
    .orderBy('numero', 'desc')
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: linhas.map((l) => paraVenda(l as unknown as Linha)), total: Number(total), pagina: f.pagina, limite: f.limite };
}

/**
 * Exclui a venda (NFC-e não emitida) com o caixa dela ainda aberto: tira os recebimentos do caixa e a conta
 * a receber. O estoque é devolvido pelo front. Caixa já fechado: recusa (o fechamento conferiu esses valores).
 */
export async function excluirVendaPdv(trx: Trx, id: string, u: UsuarioCaixa) {
  const v = await trx.selectFrom('vendasPdv').select(['numero', 'sessaoId', 'nfce', 'receitaId']).where('id', '=', id).executeTakeFirst();
  if (!v) throw naoEncontrado('Venda não encontrada');
  if (v.nfce === 'emitida') throw conflito(`A venda nº ${v.numero} tem NFC-e emitida e não pode ser excluída. Cancele a nota antes.`);
  const s = await trx.selectFrom('caixaSessoes').select('fechadaEm').where('id', '=', v.sessaoId).executeTakeFirst();
  if (s?.fechadaEm) throw conflito(`O caixa da venda nº ${v.numero} já foi fechado. Reabra o caixa para excluir a venda.`);
  await sessaoAberta(trx, v.sessaoId, u);
  if (v.receitaId) {
    const parcelas = trx.selectFrom('lancamentoParcelas').select('id').where('lancamentoId', '=', v.receitaId);
    await trx.deleteFrom('caixaMovimentos').where('lancamentoId', '=', v.receitaId).execute();
    await trx.deleteFrom('parcelaBaixas').where('parcelaId', 'in', parcelas).execute();
    await trx.deleteFrom('lancamentoParcelas').where('lancamentoId', '=', v.receitaId).execute();
  }
  await trx.deleteFrom('vendasPdv').where('id', '=', id).execute();
  if (v.receitaId) await trx.deleteFrom('lancamentos').where('id', '=', v.receitaId).execute();
  return { excluida: true };
}
