import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { zUuid } from '../../../core/http.js';

/*
 * Contas padrão por operação (tela Financeiro → Contas padrão):
 *  - recebimentos: receitas e formas de pagamento sem conta própria. É a conta marcada como "padrão" na lista
 *    de contas (as duas ficam sempre iguais);
 *  - pagamentos: despesas;
 *  - suprimento: de onde sai o dinheiro do suprimento do caixa (e do ajuste da abertura);
 *  - sangria: para onde vai a sangria e a retirada no fechamento do caixa.
 */

export const OPERACOES = ['recebimentos', 'pagamentos', 'suprimento', 'sangria'] as const;
export type OperacaoConta = (typeof OPERACOES)[number];

export const zContasPadrao = z.object(Object.fromEntries(OPERACOES.map((o) => [o, zUuid.nullish()])) as Record<OperacaoConta, z.ZodOptional<z.ZodNullable<typeof zUuid>>>);

/** { recebimentos: id, pagamentos: id, suprimento: id, sangria: id } (null = sem conta) */
export async function listarContasPadrao(trx: Trx) {
  const linhas = await trx.selectFrom('contasPadrao').select(['operacao', 'contaId']).execute();
  return Object.fromEntries(OPERACOES.map((o) => [o, linhas.find((l) => l.operacao === o)?.contaId ?? null])) as Record<OperacaoConta, string | null>;
}

/** Conta da operação; sem conta escolhida: a de sistema que valia antes (Cofre / conta padrão) */
export async function contaDaOperacao(trx: Trx, operacao: OperacaoConta) {
  const c = await trx.selectFrom('contasPadrao').select('contaId').where('operacao', '=', operacao).executeTakeFirst();
  if (c?.contaId) return c.contaId;
  const reserva =
    operacao === 'suprimento' || operacao === 'sangria'
      ? await trx.selectFrom('contasFinanceiras').select('id').where('sistema', '=', 'cofre').executeTakeFirst()
      : await trx.selectFrom('contasFinanceiras').select('id').where('padrao', '=', true).executeTakeFirst();
  return reserva?.id ?? null;
}

/** Grava as operações informadas (as ausentes ficam como estão) */
export async function salvarContasPadrao(trx: Trx, d: z.infer<typeof zContasPadrao>) {
  for (const operacao of OPERACOES) {
    const contaId = d[operacao];
    if (contaId === undefined) continue;
    if (contaId) {
      const c = await trx.selectFrom('contasFinanceiras').select(['tipo', 'ativo']).where('id', '=', contaId).executeTakeFirst();
      if (!c) throw requisicaoInvalida('Conta não encontrada', { [operacao]: 'Escolha da lista' });
      if (!c.ativo) throw requisicaoInvalida('A conta está inativa', { [operacao]: 'Conta inativa' });
      if (c.tipo === 'cartao' || c.tipo === 'caixinha') throw requisicaoInvalida('Escolha uma conta que não seja cartão de crédito nem caixinha', { [operacao]: 'Escolha outra conta' });
    } else if (operacao === 'recebimentos') {
      throw requisicaoInvalida('Escolha a conta de recebimentos', { recebimentos: 'Campo obrigatório' });
    }
    await trx
      .insertInto('contasPadrao')
      .values({ operacao, contaId: contaId ?? null })
      .onConflict((oc) => oc.columns(['tenantId', 'operacao']).doUpdateSet({ contaId: contaId ?? null }))
      .execute();
    // Recebimentos = a conta marcada como "padrão" na lista de contas
    if (operacao === 'recebimentos' && contaId) {
      await trx.updateTable('contasFinanceiras').set({ padrao: false }).where('padrao', '=', true).where('id', '<>', contaId).execute();
      await trx.updateTable('contasFinanceiras').set({ padrao: true }).where('id', '=', contaId).execute();
    }
  }
  return listarContasPadrao(trx);
}

/** Marcar uma conta como "padrão" na lista também a torna a conta de recebimentos */
export async function sincronizarRecebimentos(trx: Trx, contaId: string) {
  await trx
    .insertInto('contasPadrao')
    .values({ operacao: 'recebimentos', contaId })
    .onConflict((oc) => oc.columns(['tenantId', 'operacao']).doUpdateSet({ contaId }))
    .execute();
}

/** Operações que usam a conta (para não excluir uma conta em uso) */
export async function operacoesDaConta(trx: Trx, contaId: string) {
  const l = await trx.selectFrom('contasPadrao').select('operacao').where('contaId', '=', contaId).execute();
  return l.map((x) => x.operacao);
}
