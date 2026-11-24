import { z } from 'zod';
import { sql } from 'kysely';
import { comandoDireto, comTenant, type ContextoDireto, type Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zPaginacao, zTexto, zUuid } from '../../../core/http.js';
import type { UsuarioCaixa } from './caixa.js';

/*
 * Vendas da frente de caixa (PDV). A gravação é UMA chamada à função do banco registrar_venda_pdv (migração
 * 0088), dentro da transação da requisição — ou grava tudo, ou nada:
 *  - baixa do estoque (produto, variação, kit nos componentes, ficha técnica nos insumos), com as linhas
 *    travadas em ordem fixa e o saldo atualizado de forma relativa (vendas simultâneas não perdem baixa);
 *  - número da venda por empresa, conta a receber (origem 'pdv', categoria padrão "Frente de caixa") com uma
 *    parcela por pagamento — à vista / gera quitado já recebido no caixa; parcelado em aberto ("a prazo");
 *  - recebimentos no caixa (o troco sai do dinheiro) e a venda com os itens e o consumo de estoque.
 * Idempotente pelo id gerado no front: repetir (rede caiu, tempo esgotado) devolve a venda já gravada.
 * Aqui ficam só as conferências que não dependem do banco; a rota repete a transação em caso de concorrência.
 */

const zValor = z.coerce
  .number()
  .min(0, 'Valor inválido')
  .max(1e11)
  .transform((v) => Math.round(v * 100) / 100);
const r2 = (v: number) => Math.round(v * 100) / 100;
const n = (v: string | number | null | undefined) => Number(v ?? 0);
/**
 * Preço unitário do item: até 3 casas. A etiqueta de balança com o preço na barra lança a quantidade (3 casas) e o
 * preço = total da etiqueta ÷ quantidade, para o total do item bater com a etiqueta (2,661 kg × R$ 49,895 = R$ 132,77).
 */
const zValorUnitario = z.coerce
  .number()
  .min(0, 'Valor inválido')
  .max(1e11)
  .transform((v) => Math.round(v * 1000) / 1000);

const zComponente = z.object({ produtoId: zUuid, gradeId: zUuid.nullish(), quantidade: z.coerce.number().positive() });

export const zVendaPdv = z.object({
  /** Id gerado no front: o mesmo em todas as tentativas da venda (idempotência) */
  id: zUuid,
  itens: z
    .array(
      z.object({
        produtoId: zUuid,
        gradeId: zUuid.nullish(),
        nome: z.string().trim().min(1).max(300),
        quantidade: z.coerce.number().positive().max(9_999_999),
        valor: zValorUnitario,
        /** Composição do kit mostrada na venda (o estoque usa a do cadastro) */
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

/** Conferências sem banco: itens − desconto + acréscimo = total; pagamentos − troco = total */
export function conferirVendaPdv(d: VendaEntrada) {
  const subtotal = r2(d.itens.reduce((t, i) => t + i.valor * i.quantidade, 0));
  if (Math.abs(r2(subtotal - d.desconto + d.acrescimo) - d.total) > 0.05) throw requisicaoInvalida('O total da venda não confere com os itens, o desconto e o acréscimo.');
  const pago = r2(d.pagamentos.reduce((t, p) => t + p.valor, 0));
  if (Math.abs(r2(pago - d.troco) - d.total) > 0.009)
    throw requisicaoInvalida(pago < d.total ? `Falta pagar R$ ${(d.total - pago).toFixed(2).replace('.', ',')}.` : 'O valor pago passa do total da venda.');
}

export const zFiltroVendasPdv = zPaginacao.extend({
  sessaoId: zUuid.optional(),
  de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Número da venda ou nome do cliente */
  busca: z.string().trim().max(100).optional(),
});

type Saldo = { id: string; gradeId: string | null; estoque: number };
type Linha = { id: string; numero: number; sessaoId: string; clienteId: string | null; total: string | number; nfce: string; receitaId: string | null; criadoEm: Date | string; dados: Record<string, unknown> };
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

/** A função de entrada (api_*) ainda não existe no banco: migração pendente (0089: gravar/excluir; 0090: alterar) */
const funcaoInexistente = (e: unknown) => (e as { code?: string }).code === '42883' && /api_(registrar|excluir|alterar)_venda_pdv/.test(String((e as Error).message));

/**
 * Grava a venda em UMA ida ao banco (api_registrar_venda_pdv: o comando é a transação). Devolve a venda, os
 * saldos novos dos produtos que saíram do estoque (a tela atualiza sem outra consulta) e `repetida` quando o id
 * já estava gravado.
 */
export async function registrarVendaPdv(ctx: ContextoDireto, sessaoId: string, d: VendaEntrada, u: UsuarioCaixa) {
  const entrada = JSON.stringify({ ...d, sessaoId, administrador: u.perfil === 'administrador' });
  type R = { r: Linha & { saldos: Saldo[]; repetida: boolean } };
  let r: R['r'];
  try {
    r = (await comandoDireto(sql<R>`select api_registrar_venda_pdv(${ctx.tenantId}::uuid, ${ctx.usuarioId}::uuid, ${ctx.role}, ${entrada}::jsonb) as r`)).rows[0].r;
  } catch (e) {
    // Banco ainda sem a 0089 (código novo antes da migração): mesma função da 0088, numa transação da API
    if (!funcaoInexistente(e)) throw e;
    r = await comTenant(ctx.tenantId, ctx.usuarioId ?? undefined, async (trx) => (await sql<R>`select registrar_venda_pdv(${entrada}::jsonb) as r`.execute(trx)).rows[0].r);
  }
  return { ...paraVenda(r), saldos: r.saldos.map((s) => ({ ...s, estoque: n(s.estoque) })), repetida: r.repetida };
}

/**
 * Altera a venda (Editar em Últimos pedidos) em UMA ida ao banco (api_alterar_venda_pdv, migração 0090): mesmo id e
 * número; o estoque recebe só a diferença do consumo e as parcelas/recebimentos do caixa são refeitos — tudo ou nada.
 * Só com a NFC-e não emitida, o caixa da venda aberto e sem parcela a prazo recebida depois. Repetir a mesma
 * alteração (rede caiu) chega ao mesmo resultado.
 */
export async function alterarVendaPdv(ctx: ContextoDireto, id: string, d: VendaEntrada, u: UsuarioCaixa) {
  const entrada = JSON.stringify({ ...d, id, administrador: u.perfil === 'administrador' });
  type R = { r: Linha & { saldos: Saldo[] } };
  let r: R['r'];
  try {
    r = (await comandoDireto(sql<R>`select api_alterar_venda_pdv(${ctx.tenantId}::uuid, ${ctx.usuarioId}::uuid, ${ctx.role}, ${entrada}::jsonb) as r`)).rows[0].r;
  } catch (e) {
    // Código novo antes da migração 0090 no banco: não há caminho anterior para alterar
    if (funcaoInexistente(e)) throw conflito('Alterar venda ainda não está disponível: falta aplicar a atualização do banco (migração 0090).');
    throw e;
  }
  return { ...paraVenda(r), saldos: r.saldos.map((s) => ({ ...s, estoque: n(s.estoque) })) };
}

export async function obterVendaPdv(trx: Trx, id: string) {
  const l = await trx.selectFrom('vendasPdv').select(colunas).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('Venda não encontrada');
  return paraVenda(l as unknown as Linha);
}

/** Vendas do PDV, mais recentes primeiro (paginado; período pelo índice de data) */
export async function listarVendasPdv(trx: Trx, f: z.infer<typeof zFiltroVendasPdv>) {
  let q = trx.selectFrom('vendasPdv');
  if (f.sessaoId) q = q.where('sessaoId', '=', f.sessaoId);
  // Limites do dia no fuso da empresa → comparação direta com criado_em (usa o índice)
  if (f.de) q = q.where('criadoEm', '>=', sql<Date>`(${f.de}::date)::timestamp at time zone 'America/Sao_Paulo'`);
  if (f.ate) q = q.where('criadoEm', '<', sql<Date>`(${f.ate}::date + 1)::timestamp at time zone 'America/Sao_Paulo'`);
  if (f.busca) {
    const b = f.busca;
    q = /^\d{1,9}$/.test(b) ? q.where('numero', '=', Number(b)) : q.where(sql<string>`dados->>'cliente'`, 'ilike', `%${b.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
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
 * Exclui a venda (função do banco, atômica): devolve ao estoque exatamente o que saiu, tira os recebimentos do
 * caixa e a conta a receber. Só com o caixa da venda aberto e sem NFC-e emitida.
 */
export async function excluirVendaPdv(ctx: ContextoDireto, id: string, u: UsuarioCaixa) {
  const admin = u.perfil === 'administrador';
  type R = { r: { excluida: boolean; saldos: Saldo[] } };
  let r: R['r'];
  try {
    r = (await comandoDireto(sql<R>`select api_excluir_venda_pdv(${ctx.tenantId}::uuid, ${ctx.usuarioId}::uuid, ${ctx.role}, ${id}::uuid, ${admin}) as r`)).rows[0].r;
  } catch (e) {
    if (!funcaoInexistente(e)) throw e;
    r = await comTenant(ctx.tenantId, ctx.usuarioId ?? undefined, async (trx) => (await sql<R>`select excluir_venda_pdv(${id}::uuid, ${admin}) as r`.execute(trx)).rows[0].r);
  }
  return { excluida: r.excluida, saldos: r.saldos.map((s) => ({ ...s, estoque: n(s.estoque) })) };
}
