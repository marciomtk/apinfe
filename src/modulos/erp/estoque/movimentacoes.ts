import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zTexto, zUuid } from '../../../core/http.js';
import { atualizarSaldos, listarProdutos } from './produtos.js';

/*
 * Movimentações manuais de estoque (a origem do saldo: o cadastro não dá saldo inicial). Uma linha por produto;
 * a "Nova movimentação" grava várias de uma vez (ex.: um balanço) com a mesma data/descrição e o mesmo grupoId,
 * e cada produto tem o seu tipo: entrada ou saída de quantidade. O custo médio não muda aqui (só pela entrada de
 * compra). Gravar, editar e excluir aplicam ou desfazem o efeito no saldo do produto (ou da linha da grade) na
 * mesma transação; a resposta traz os produtos alterados para a tela atualizar o saldo.
 */

const zTipo = z.enum(['entrada', 'saida'], { error: 'Tipo de movimento inválido' });

const zItem = z.object({
  produtoId: zUuid,
  /** Produto com variação: a linha da grade movimentada */
  gradeId: zUuid.nullish().transform((v) => v ?? null),
  tipo: zTipo,
  quantidade: z.coerce.number({ error: 'Quantidade inválida' }).positive('A quantidade precisa ser maior que zero'),
});

const zCabecalho = z.object({ data: zData, descricao: zTexto(1000) });

export const zMovimentacao = zCabecalho.extend({ itens: z.array(zItem).min(1, 'Adicione ao menos um produto').max(1000) });
/** Edição de uma linha: a data e a descrição, e o produto/tipo/quantidade dela */
export const zEdicao = zCabecalho.extend(zItem.shape);

type Linha = z.infer<typeof zItem>;

const COLUNAS = ['m.id', 'm.codigo', 'm.grupoId', 'm.tipo', 'm.data', 'm.descricao', 'm.produtoId', 'm.gradeId', 'm.quantidade', 'm.criadoEm', 'm.atualizadoEm'] as const;

export async function listarMovimentacoes(trx: Trx, ids?: string[]) {
  if (ids && !ids.length) return [];
  const linhas = await trx
    .selectFrom('estoqueMovimentacoes as m')
    .innerJoin('estoqueProdutos as p', 'p.id', 'm.produtoId')
    .leftJoin('usuarios as u', 'u.id', 'm.criadoPor')
    .select([...COLUNAS, 'p.nome as produtoNome', 'p.codigo as produtoCodigo', 'u.nome as usuarioNome'])
    .$if(!!ids, (q) => q.where('m.id', 'in', ids!))
    .orderBy('m.data', 'desc')
    .orderBy('m.codigo', 'desc')
    .execute();
  return linhas.map((m) => ({
    ...m,
    codigo: Number(m.codigo),
    produtoCodigo: Number(m.produtoCodigo),
    quantidade: Number(m.quantidade),
    usuarioNome: m.usuarioNome ?? '',
  }));
}

/** Aplica (sinal 1) ou desfaz (sinal -1) o efeito da movimentação no saldo */
async function aplicar(trx: Trx, m: Linha, sinal: 1 | -1) {
  await atualizarSaldos(trx, [{ id: m.produtoId, ...(m.gradeId && { gradeId: m.gradeId }), estoque: (m.tipo === 'entrada' ? m.quantidade : -m.quantidade) * sinal }]);
}

/** Kit e produto com variação (sem a linha da grade) não têm saldo próprio */
async function conferirProduto(trx: Trx, l: Linha) {
  if (l.gradeId) return;
  const p = await trx.selectFrom('estoqueProdutos').select('formato').where('id', '=', l.produtoId).executeTakeFirst();
  if (!p) throw naoEncontrado('Produto não encontrado');
  if (p.formato === 'kit') throw requisicaoInvalida('O kit não tem estoque próprio: movimente os produtos que o compõem');
  if (p.formato === 'variacao') throw requisicaoInvalida('O estoque do produto com variação fica em cada variação: informe a variação');
}

const resposta = async (trx: Trx, ids: string[], produtos: string[]) => ({
  movimentacoes: await listarMovimentacoes(trx, ids),
  produtos: await listarProdutos(trx, [...new Set(produtos)]),
});

/** "Concluir" da Nova movimentação: uma linha por produto, todas no mesmo grupo */
export async function registrarMovimentacao(trx: Trx, d: z.infer<typeof zMovimentacao>) {
  const repetido = d.itens.find((it, i) => d.itens.findIndex((o) => o.produtoId === it.produtoId && o.gradeId === it.gradeId) !== i);
  if (repetido) throw requisicaoInvalida('O mesmo produto aparece mais de uma vez na movimentação');
  const grupoId = randomUUID();
  const ids: string[] = [];
  for (const it of d.itens) {
    await conferirProduto(trx, it);
    const { id } = await trx.insertInto('estoqueMovimentacoes').values({ grupoId, data: d.data, descricao: d.descricao, ...it }).returning('id').executeTakeFirstOrThrow();
    await aplicar(trx, it, 1);
    ids.push(id);
  }
  return resposta(trx, ids, d.itens.map((i) => i.produtoId));
}

async function buscar(trx: Trx, id: string): Promise<Linha> {
  const m = await trx.selectFrom('estoqueMovimentacoes').select(['tipo', 'produtoId', 'gradeId', 'quantidade']).where('id', '=', id).forUpdate().executeTakeFirst();
  if (!m) throw naoEncontrado('Movimentação não encontrada');
  return { ...m, tipo: m.tipo as Linha['tipo'], quantidade: Number(m.quantidade) };
}

/** "Editar": desfaz o efeito antigo e aplica o novo */
export async function editarMovimentacao(trx: Trx, id: string, d: z.infer<typeof zEdicao>) {
  const antiga = await buscar(trx, id);
  const { data, descricao, ...nova } = d;
  await conferirProduto(trx, nova);
  await aplicar(trx, antiga, -1);
  await trx.updateTable('estoqueMovimentacoes').set({ data, descricao, ...nova }).where('id', '=', id).execute();
  await aplicar(trx, nova, 1);
  return resposta(trx, [id], [antiga.produtoId, nova.produtoId]);
}

/** "Excluir": remove e devolve o saldo */
export async function excluirMovimentacao(trx: Trx, id: string) {
  const m = await buscar(trx, id);
  await aplicar(trx, m, -1);
  await trx.deleteFrom('estoqueMovimentacoes').where('id', '=', id).execute();
  return resposta(trx, [], [m.produtoId]);
}

/* ---------- Importação das que estavam só no navegador ---------- */

export const zImportar = z.object({
  movimentacoes: z
    .array(
      z.object({
        id: zUuid,
        grupoId: zUuid,
        /** O navegador ainda pode ter ajustes de custo médio antigos: ficam de fora */
        tipo: z.string(),
        data: zData,
        descricao: zTexto(1000),
        produtoId: zUuid,
        quantidade: z.coerce.number().default(0),
      }),
    )
    .max(20000),
});

/**
 * Traz o registro das movimentações feitas quando elas ficavam só no navegador (mantém o id). O saldo não muda:
 * o efeito delas já foi gravado no produto na época. Já importadas, ajustes de custo e de produto que não existe
 * mais ficam de fora.
 */
export async function importarMovimentacoes(trx: Trx, movs: z.infer<typeof zImportar>['movimentacoes']) {
  let importadas = 0;
  for (const m of movs) {
    if ((m.tipo !== 'entrada' && m.tipo !== 'saida') || !m.quantidade) continue;
    if (await trx.selectFrom('estoqueMovimentacoes').select('id').where('id', '=', m.id).executeTakeFirst()) continue;
    if (!(await trx.selectFrom('estoqueProdutos').select('id').where('id', '=', m.produtoId).executeTakeFirst())) continue;
    await trx
      .insertInto('estoqueMovimentacoes')
      .values({ id: m.id, grupoId: m.grupoId, tipo: m.tipo, data: m.data, descricao: m.descricao, produtoId: m.produtoId, quantidade: Math.abs(m.quantidade) })
      .execute();
    importadas++;
  }
  return { importadas };
}
