import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zUuid } from '../../../core/http.js';

/*
 * Formas de pagamento da empresa. Cada uma diz em qual conta financeira o valor cai (vazio = conta padrão)
 * e qual é o meio de pagamento na NF-e/NFC-e (tPag). As criadas pelo sistema não se excluem (só inativam).
 */

/** Meios de pagamento da NF-e/NFC-e (tPag, NT 2020.006 / 2023.004) */
export const MEIOS_NFE: Record<string, string> = {
  '01': 'Dinheiro',
  '02': 'Cheque',
  '03': 'Cartão de crédito',
  '04': 'Cartão de débito',
  '05': 'Crédito em loja',
  '10': 'Vale alimentação',
  '11': 'Vale refeição',
  '12': 'Vale presente',
  '13': 'Vale combustível',
  '15': 'Boleto bancário',
  '16': 'Depósito bancário',
  '17': 'PIX dinâmico',
  '18': 'Transferência bancária, carteira digital',
  '19': 'Programa de fidelidade, cashback, crédito virtual',
  '20': 'PIX estático',
  '21': 'Crédito em loja',
  '22': 'Pagamento eletrônico não informado',
  '90': 'Sem pagamento',
  '99': 'Outros',
};

export const zForma = z.object({
  nome: zObrigatorio(60),
  meioNfe: z.string().refine((v) => v in MEIOS_NFE, 'Meio de pagamento inválido'),
  /** null/vazio = conta padrão da empresa */
  contaFinanceiraId: zUuid.nullish().or(z.literal('').transform(() => null)),
  ativo: z.boolean().default(true),
  // Regras (opcionais: quem não manda, como "ativar/inativar", mantém o que está gravado)
  prazoDias: z.coerce.number().int().min(0, 'Prazo inválido').max(999, 'Até 999 dias').optional(),
  maxParcelas: z.coerce.number().int().min(1, 'Mínimo 1 (só à vista)').max(60, 'Até 60 parcelas').optional(),
  taxaAdministrativa: z.coerce
    .number()
    .min(0, 'Taxa inválida')
    .max(100, 'Até 100%')
    .transform((v) => Math.round(v * 100) / 100)
    .optional(),
  geraQuitado: z.boolean().optional(),
  ocultarVenda: z.boolean().optional(),
  permitePos: z.boolean().optional(),
  ocultarCardapio: z.boolean().optional(),
  autoNfce: z.boolean().optional(),
});

/**
 * Meios que só aceitam à vista: 01 Dinheiro, 04 Cartão de Débito, 10–13 vales, 17/20 Pix, 19 fidelidade/cashback/crédito
 * virtual e 90 Sem pagamento. Neles o máximo de parcelas é sempre 1 (o cadastro não deixa parcelar o débito).
 */
export const MEIOS_SO_A_VISTA = new Set(['01', '04', '10', '11', '12', '13', '17', '19', '20', '90']);

/** Só as regras informadas (as ausentes ficam como estão / com o padrão do banco); meio só à vista grava 1 parcela */
const regras = (d: FormaEntrada) =>
  Object.fromEntries([
    ...(['prazoDias', 'maxParcelas', 'taxaAdministrativa', 'geraQuitado', 'ocultarVenda', 'permitePos', 'ocultarCardapio', 'autoNfce'] as const)
      .filter((k) => d[k] !== undefined)
      .map((k) => [k, k === 'taxaAdministrativa' ? String(d[k]) : d[k]]),
    ...(MEIOS_SO_A_VISTA.has(d.meioNfe) ? [['maxParcelas', 1]] : []),
  ]);

type FormaEntrada = z.infer<typeof zForma>;

/** Lista as formas; pos = só as que o app da maquininha aceita (ativas e marcadas "Permite na POS") */
export async function listarFormas(trx: Trx, filtro: { pos?: boolean } = {}) {
  const lista = await trx
    .selectFrom('formasPagamento as f')
    .leftJoin('contasFinanceiras as c', 'c.id', 'f.contaFinanceiraId')
    .select([
      'f.id',
      'f.codigo',
      'f.nome',
      'f.meioNfe',
      'f.contaFinanceiraId',
      'f.ativo',
      'f.sistema',
      'f.ordem',
      'f.prazoDias',
      'f.maxParcelas',
      'f.taxaAdministrativa',
      'f.geraQuitado',
      'f.ocultarVenda',
      'f.permitePos',
      'f.ocultarCardapio',
      'f.autoNfce',
      'c.nome as contaNome',
    ])
    .$if(!!filtro.pos, (q) => q.where('f.permitePos', '=', true).where('f.ativo', '=', true))
    .orderBy('f.ordem')
    .orderBy(sql`lower(f.nome)`)
    .execute();
  const padrao = await trx.selectFrom('contasFinanceiras').select(['id', 'nome']).where('padrao', '=', true).executeTakeFirst();
  return lista.map((f) => ({
    id: f.id,
    codigo: Number(f.codigo),
    nome: f.nome,
    meioNfe: f.meioNfe,
    meioNfeDescricao: MEIOS_NFE[f.meioNfe] ?? '',
    contaFinanceiraId: f.contaFinanceiraId,
    /** Conta onde o valor cai de fato (a padrão, quando a forma não tem conta) */
    contaEfetivaId: f.contaFinanceiraId ?? padrao?.id ?? null,
    contaEfetivaNome: f.contaNome ?? padrao?.nome ?? '',
    usaContaPadrao: !f.contaFinanceiraId,
    ativo: f.ativo,
    sistema: f.sistema,
    prazoDias: f.prazoDias,
    maxParcelas: f.maxParcelas,
    taxaAdministrativa: Number(f.taxaAdministrativa),
    geraQuitado: f.geraQuitado,
    ocultarVenda: f.ocultarVenda,
    permitePos: f.permitePos,
    ocultarCardapio: f.ocultarCardapio,
    autoNfce: f.autoNfce,
  }));
}

async function obter(trx: Trx, id: string) {
  const f = await trx.selectFrom('formasPagamento').select(['id', 'sistema']).where('id', '=', id).executeTakeFirst();
  if (!f) throw naoEncontrado('Forma de pagamento não encontrada');
  return f;
}

async function conferir(trx: Trx, d: FormaEntrada, id?: string) {
  const mesmoNome = await trx
    .selectFrom('formasPagamento')
    .select('id')
    .where(sql`lower(nome)`, '=', d.nome.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (mesmoNome) throw conflito('Já existe uma forma de pagamento com este nome', { nome: 'Já existe uma forma de pagamento com este nome' });
  if (d.contaFinanceiraId) {
    const c = await trx.selectFrom('contasFinanceiras').select(['tipo', 'ativo']).where('id', '=', d.contaFinanceiraId).executeTakeFirst();
    if (!c) throw requisicaoInvalida('Conta financeira não encontrada', { contaFinanceiraId: 'Conta não encontrada' });
    if (!c.ativo) throw requisicaoInvalida('A conta financeira está inativa', { contaFinanceiraId: 'Conta inativa' });
    if (c.tipo === 'cartao') throw requisicaoInvalida('Recebimentos não podem cair numa conta de cartão de crédito', { contaFinanceiraId: 'Escolha outra conta' });
  }
}

const unica = async (trx: Trx, id: string) => (await listarFormas(trx)).find((f) => f.id === id)!;

export async function criarForma(trx: Trx, d: FormaEntrada) {
  await conferir(trx, d);
  const ordem = await trx.selectFrom('formasPagamento').select((eb) => eb.fn.max('ordem').as('m')).executeTakeFirst();
  const { id } = await trx
    .insertInto('formasPagamento')
    .values({ nome: d.nome, meioNfe: d.meioNfe, contaFinanceiraId: d.contaFinanceiraId ?? null, ativo: d.ativo, ordem: Number(ordem?.m ?? 0) + 1, ...regras(d) })
    .returning('id')
    .executeTakeFirstOrThrow();
  return unica(trx, id);
}

export async function alterarForma(trx: Trx, id: string, d: FormaEntrada) {
  await obter(trx, id);
  await conferir(trx, d, id);
  await trx.updateTable('formasPagamento').set({ nome: d.nome, meioNfe: d.meioNfe, contaFinanceiraId: d.contaFinanceiraId ?? null, ativo: d.ativo, ...regras(d) }).where('id', '=', id).execute();
  return unica(trx, id);
}

export async function excluirForma(trx: Trx, id: string) {
  const f = await obter(trx, id);
  if (f.sistema) throw requisicaoInvalida('As formas de pagamento padrão não podem ser excluídas: inative a que não usar');
  await trx.deleteFrom('formasPagamento').where('id', '=', id).execute();
}
