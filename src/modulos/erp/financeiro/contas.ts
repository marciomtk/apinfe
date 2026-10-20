import { operacoesDaConta, sincronizarRecebimentos } from './contasPadrao.js';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import type { Selectable } from 'kysely';
import type { ContasFinanceirasTabela } from '../../../db/esquema.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto, zUuid } from '../../../core/http.js';

/*
 * Contas financeiras da empresa. Regras:
 *  - uma conta padrão (sugerida nos lançamentos); trocar a padrão desmarca a anterior;
 *  - "Caixa Diário" e "Cofre" são contas de sistema da frente de caixa: só mudam nome e saldo inicial;
 *  - o saldo inicial vale a partir de `inicio` (saldo final do dia anterior) e a data não pode ser futura;
 *  - uma caixinha pode ser caixa da frente de caixa (frenteCaixa), com os usuários que podem operá-la
 *    (nenhum = todos). O "Caixa Diário" sempre é caixa; com o caixa aberto não se desmarca nem inativa.
 */

const TIPOS = ['corrente', 'caixinha', 'cofre', 'cartao', 'investimento', 'poupanca', 'recebimento', 'aplicacao', 'outras'] as const;
const zDia = z.coerce.number().int().min(1, 'Dia inválido').max(31, 'Dia inválido');
const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');

export const zConta = z
  .object({
    tipo: z.enum(TIPOS, { error: 'Tipo de conta inválido' }),
    nome: zObrigatorio(100),
    banco: zTexto(100),
    agencia: zTexto(20),
    conta: zTexto(30),
    modalidade: z.enum(['', 'PJ', 'PF']).default(''),
    integracao: z.enum(['manual', 'automatica']).default('manual'),
    padrao: z.boolean().default(false),
    ativo: z.boolean().default(true),
    inicio: zData,
    saldoInicial: z.coerce.number().min(-1e13).max(1e13).default(0),
    cartao: z
      .object({
        ultimos4: z.string().regex(/^\d{4}$/, 'Informe os 4 últimos números'),
        bandeira: zObrigatorio(40),
        emissor: zObrigatorio(100),
        contaPagamento: zUuid,
        fechamento: zDia,
        vencimento: zDia,
      })
      .nullish(),
    contaVinculada: zUuid.nullish(),
    empresaRecebimento: zTexto(60),
    frenteCaixa: z.boolean().default(false),
    usuariosCaixa: z.array(zUuid).max(200).default([]),
  })
  .superRefine((c, ctx) => {
    const exigir = (campo: string, ok: unknown, msg = 'Campo obrigatório') => !ok && ctx.addIssue({ code: 'custom', path: [campo], message: msg });
    if (c.inicio > new Date().toISOString().slice(0, 10)) ctx.addIssue({ code: 'custom', path: ['inicio'], message: 'A data não pode ser futura' });
    switch (c.tipo) {
      case 'corrente':
        exigir('banco', c.banco);
        exigir('agencia', c.agencia);
        exigir('conta', c.conta);
        exigir('modalidade', c.modalidade);
        break;
      case 'cartao':
        exigir('cartao', c.cartao, 'Informe os dados do cartão');
        break;
      case 'investimento':
      case 'aplicacao':
        exigir('banco', c.banco);
        break;
      case 'poupanca':
        exigir('banco', c.banco);
        exigir('modalidade', c.modalidade);
        break;
      case 'recebimento':
        exigir('empresaRecebimento', c.empresaRecebimento);
        break;
    }
  });

type ContaEntrada = z.infer<typeof zConta>;

const paraConta = (c: Selectable<ContasFinanceirasTabela>, formas: number, usuariosCaixa: string[]) => ({
  id: c.id,
  codigo: Number(c.codigo),
  tipo: c.tipo,
  nome: c.nome,
  sistema: c.sistema,
  padrao: c.padrao,
  ativo: c.ativo,
  banco: c.banco,
  agencia: c.agencia,
  conta: c.numeroConta,
  modalidade: c.modalidade,
  integracao: c.integracao,
  inicio: c.inicioLancamentos,
  saldoInicial: Number(c.saldoInicial),
  cartao:
    c.tipo === 'cartao'
      ? {
          ultimos4: c.cartaoUltimos4,
          bandeira: c.cartaoBandeira,
          emissor: c.cartaoEmissor,
          contaPagamento: c.cartaoContaPagamentoId ?? '',
          fechamento: String(c.cartaoDiaFechamento ?? ''),
          vencimento: String(c.cartaoDiaVencimento ?? ''),
        }
      : null,
  contaVinculada: c.contaVinculadaId,
  empresaRecebimento: c.empresaRecebimento,
  /** Caixa da frente de caixa e quem pode operá-lo (vazio = todos os usuários) */
  frenteCaixa: c.frenteCaixa,
  usuariosCaixa,
  /** Formas de pagamento que caem nesta conta (as sem conta caem na padrão) */
  formasPagamento: formas,
});

export async function listarContas(trx: Trx) {
  const contas = await trx.selectFrom('contasFinanceiras').selectAll().orderBy(sql`lower(nome)`).execute();
  const formas = await trx.selectFrom('formasPagamento').select(['contaFinanceiraId']).execute();
  const vinculos = await trx.selectFrom('contaCaixaUsuarios').select(['contaId', 'usuarioId']).execute();
  const padrao = contas.find((c) => c.padrao)?.id;
  return contas.map((c) =>
    paraConta(
      c,
      formas.filter((f) => (f.contaFinanceiraId ?? padrao) === c.id).length,
      vinculos.filter((v) => v.contaId === c.id).map((v) => v.usuarioId),
    ),
  );
}

async function obter(trx: Trx, id: string) {
  const c = await trx.selectFrom('contasFinanceiras').selectAll().where('id', '=', id).executeTakeFirst();
  if (!c) throw naoEncontrado('Conta financeira não encontrada');
  return c;
}

export async function obterConta(trx: Trx, id: string) {
  const conta = (await listarContas(trx)).find((c) => c.id === id);
  if (!conta) throw naoEncontrado('Conta financeira não encontrada');
  return conta;
}

/** Conta referenciada (pagamento do cartão) precisa existir e não ser cartão */
async function conferirReferencias(trx: Trx, d: ContaEntrada, id?: string) {
  const ref = d.tipo === 'cartao' ? d.cartao?.contaPagamento : null;
  if (!ref) return;
  if (ref === id) throw requisicaoInvalida('Uma conta não pode ser vinculada a ela mesma');
  const r = await trx.selectFrom('contasFinanceiras').select(['tipo']).where('id', '=', ref).executeTakeFirst();
  if (!r) throw requisicaoInvalida('Conta vinculada não encontrada');
  if (r.tipo === 'cartao') throw requisicaoInvalida('Escolha uma conta que não seja cartão de crédito');
}

async function conferirNome(trx: Trx, nome: string, id?: string) {
  const r = await trx
    .selectFrom('contasFinanceiras')
    .select('id')
    .where(sql`lower(nome)`, '=', nome.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (r) throw conflito('Já existe uma conta financeira com este nome', { nome: 'Já existe uma conta financeira com este nome' });
}

const colunas = (d: ContaEntrada) => {
  const cartao = d.tipo === 'cartao' ? d.cartao : null;
  const bancaria = ['corrente', 'poupanca', 'investimento', 'aplicacao'].includes(d.tipo);
  return {
    tipo: d.tipo,
    nome: d.nome,
    banco: bancaria ? d.banco : cartao ? d.cartao!.emissor : '',
    agencia: d.tipo === 'corrente' ? d.agencia : '',
    numeroConta: d.tipo === 'corrente' ? d.conta : '',
    modalidade: d.tipo === 'corrente' || d.tipo === 'poupanca' ? d.modalidade : ('' as const),
    integracao: d.tipo === 'corrente' ? d.integracao : ('manual' as const),
    ativo: d.ativo,
    inicioLancamentos: d.inicio,
    saldoInicial: d.saldoInicial,
    cartaoUltimos4: cartao?.ultimos4 ?? '',
    cartaoBandeira: cartao?.bandeira ?? '',
    cartaoEmissor: cartao?.emissor ?? '',
    cartaoContaPagamentoId: cartao?.contaPagamento ?? null,
    cartaoDiaFechamento: cartao?.fechamento ?? null,
    cartaoDiaVencimento: cartao?.vencimento ?? null,
    // Conta corrente vinculada (investimento/poupança) não é mais usada: não grava vínculo
    contaVinculadaId: null,
    empresaRecebimento: d.tipo === 'recebimento' ? d.empresaRecebimento : '',
    frenteCaixa: d.tipo === 'caixinha' && d.frenteCaixa,
  };
};

/** Usuários do caixa: substitui a lista (só em caixinha marcada como caixa) */
async function gravarUsuariosCaixa(trx: Trx, contaId: string, d: ContaEntrada, caixa: boolean) {
  await trx.deleteFrom('contaCaixaUsuarios').where('contaId', '=', contaId).execute();
  const ids = caixa ? [...new Set(d.usuariosCaixa)] : [];
  if (!ids.length) return;
  const existentes = await trx.selectFrom('usuarios').select('id').where('id', 'in', ids).execute();
  if (existentes.length !== ids.length) throw requisicaoInvalida('Usuário do caixa não encontrado', { usuariosCaixa: 'Usuário não encontrado' });
  await trx.insertInto('contaCaixaUsuarios').values(ids.map((usuarioId) => ({ contaId, usuarioId }))).execute();
}

const caixaAberto = async (trx: Trx, contaId: string) =>
  !!(await trx.selectFrom('caixaSessoes').select('id').where('contaId', '=', contaId).where('fechadaEm', 'is', null).executeTakeFirst());

/** Marca esta conta como padrão (desmarca a anterior antes, por causa do índice único) */
async function tornarPadrao(trx: Trx, id: string) {
  await trx.updateTable('contasFinanceiras').set({ padrao: false }).where('padrao', '=', true).where('id', '<>', id).execute();
  await trx.updateTable('contasFinanceiras').set({ padrao: true }).where('id', '=', id).execute();
  // A conta padrão é a conta de recebimentos (tela Contas padrão)
  await sincronizarRecebimentos(trx, id);
}

export async function criarConta(trx: Trx, d: ContaEntrada) {
  await conferirNome(trx, d.nome);
  await conferirReferencias(trx, d);
  if (d.padrao && !d.ativo) throw requisicaoInvalida('A conta padrão precisa estar ativa');
  const { id } = await trx.insertInto('contasFinanceiras').values(colunas(d)).returning('id').executeTakeFirstOrThrow();
  if (d.padrao) await tornarPadrao(trx, id);
  await gravarUsuariosCaixa(trx, id, d, colunas(d).frenteCaixa);
  return obterConta(trx, id);
}

export async function alterarConta(trx: Trx, id: string, d: ContaEntrada) {
  const atual = await obter(trx, id);
  await conferirNome(trx, d.nome, id);
  if (atual.sistema) {
    // Caixa e cofre: só nome, saldo inicial e data de início
    if (d.tipo !== atual.tipo) throw requisicaoInvalida('O tipo da conta do caixa não pode ser alterado');
    if (!d.ativo) throw requisicaoInvalida('As contas do caixa não podem ser inativadas');
  }
  await conferirReferencias(trx, d, id);
  // O "Caixa Diário" é sempre caixa; o cofre nunca
  const novas = { ...colunas(d), ...(atual.sistema === 'caixa' ? { frenteCaixa: true } : atual.sistema === 'cofre' ? { frenteCaixa: false } : {}) };
  if (atual.frenteCaixa && (!novas.frenteCaixa || !d.ativo) && (await caixaAberto(trx, id)))
    throw requisicaoInvalida('Este caixa está aberto. Feche o caixa antes de inativar a conta ou deixar de usá-la como caixa.');
  if (atual.padrao && !d.padrao) throw requisicaoInvalida('Para deixar de ser padrão, marque outra conta como padrão', { padrao: 'Marque outra conta como padrão' });
  if ((atual.padrao || d.padrao) && !d.ativo) throw requisicaoInvalida('A conta padrão precisa estar ativa');
  await trx.updateTable('contasFinanceiras').set(novas).where('id', '=', id).execute();
  if (d.padrao && !atual.padrao) await tornarPadrao(trx, id);
  await gravarUsuariosCaixa(trx, id, d, novas.frenteCaixa);
  return obterConta(trx, id);
}

/** Torna a conta padrão (atalho da lista) */
export async function definirPadrao(trx: Trx, id: string) {
  const atual = await obter(trx, id);
  if (!atual.ativo) throw requisicaoInvalida('Ative a conta antes de torná-la padrão');
  if (atual.tipo === 'cartao') throw requisicaoInvalida('Cartão de crédito não pode ser a conta padrão');
  await tornarPadrao(trx, id);
  return listarContas(trx);
}

export async function excluirConta(trx: Trx, id: string) {
  const atual = await obter(trx, id);
  if (atual.sistema) throw requisicaoInvalida('As contas do caixa não podem ser excluídas');
  if (atual.padrao) throw requisicaoInvalida('A conta padrão não pode ser excluída. Marque outra conta como padrão antes.');
  if (await trx.selectFrom('caixaSessoes').select('id').where('contaId', '=', id).executeTakeFirst())
    throw conflito('Este caixa já teve aberturas. Para não usá-lo mais, inative a conta.');
  const operacoes = await operacoesDaConta(trx, id);
  if (operacoes.length)
    throw conflito(`Esta conta é a conta padrão de: ${operacoes.join(', ')}. Troque em Financeiro → Contas padrão antes de excluir.`);
  const formas = await trx.selectFrom('formasPagamento').select('nome').where('contaFinanceiraId', '=', id).execute();
  if (formas.length)
    throw conflito(`Esta conta recebe as formas de pagamento: ${formas.map((f) => f.nome).join(', ')}. Troque a conta delas antes de excluir.`);
  const vinculadas = await trx
    .selectFrom('contasFinanceiras')
    .select('nome')
    .where((eb) => eb.or([eb('cartaoContaPagamentoId', '=', id), eb('contaVinculadaId', '=', id)]))
    .execute();
  if (vinculadas.length) throw conflito(`Esta conta está vinculada a: ${vinculadas.map((v) => v.nome).join(', ')}. Troque o vínculo antes de excluir.`);
  await trx.deleteFrom('contasFinanceiras').where('id', '=', id).execute();
}
