import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zTexto, zUuid } from '../../../core/http.js';
import { atualizarSaldos, listarProdutos } from './produtos.js';

/*
 * Movimentações manuais de estoque (a origem do saldo: o cadastro não dá saldo inicial). Uma linha por produto;
 * a "Nova movimentação" grava várias de uma vez (ex.: um balanço) com a mesma data/descrição e o mesmo grupoId
 * (a movimentação: editar e excluir valem para o grupo inteiro), e cada produto tem o seu tipo: entrada ou saída de quantidade. O custo médio não muda aqui (só pela entrada de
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

/** Grava os itens no grupo (novo ou o da movimentação editada) e aplica cada um no saldo */
async function gravarItens(trx: Trx, grupoId: string, d: z.infer<typeof zMovimentacao>) {
  const repetido = d.itens.find((it, i) => d.itens.findIndex((o) => o.produtoId === it.produtoId && o.gradeId === it.gradeId) !== i);
  if (repetido) throw requisicaoInvalida('O mesmo produto aparece mais de uma vez na movimentação');
  const ids: string[] = [];
  for (const it of d.itens) {
    await conferirProduto(trx, it);
    const { id } = await trx.insertInto('estoqueMovimentacoes').values({ grupoId, data: d.data, descricao: d.descricao, ...it }).returning('id').executeTakeFirstOrThrow();
    await aplicar(trx, it, 1);
    ids.push(id);
  }
  return ids;
}

/** "Concluir" da Nova movimentação: uma linha por produto, todas no mesmo grupo */
export async function registrarMovimentacao(trx: Trx, d: z.infer<typeof zMovimentacao>) {
  const ids = await gravarItens(trx, randomUUID(), d);
  return resposta(trx, ids, d.itens.map((i) => i.produtoId));
}

/** Linhas da movimentação (travadas até o fim da transação) */
async function doGrupo(trx: Trx, grupoId: string): Promise<(Linha & { id: string })[]> {
  const linhas = await trx.selectFrom('estoqueMovimentacoes').select(['id', 'tipo', 'produtoId', 'gradeId', 'quantidade']).where('grupoId', '=', grupoId).forUpdate().execute();
  if (!linhas.length) throw naoEncontrado('Movimentação não encontrada');
  return linhas.map((m) => ({ ...m, tipo: m.tipo as Linha['tipo'], quantidade: Number(m.quantidade) }));
}

/** Desfaz o efeito das linhas no saldo e apaga */
async function desfazer(trx: Trx, linhas: (Linha & { id: string })[]) {
  for (const l of linhas) await aplicar(trx, l, -1);
  await trx.deleteFrom('estoqueMovimentacoes').where('id', 'in', linhas.map((l) => l.id)).execute();
}

/** "Editar": a movimentação inteira (data, descrição e os produtos) — desfaz as linhas antigas e grava as novas no mesmo grupo */
export async function editarMovimentacao(trx: Trx, grupoId: string, d: z.infer<typeof zMovimentacao>) {
  const antigas = await doGrupo(trx, grupoId);
  await desfazer(trx, antigas);
  const ids = await gravarItens(trx, grupoId, d);
  return resposta(trx, ids, [...antigas.map((l) => l.produtoId), ...d.itens.map((i) => i.produtoId)]);
}

/** "Excluir": remove a movimentação inteira e devolve o saldo */
export async function excluirMovimentacao(trx: Trx, grupoId: string) {
  const linhas = await doGrupo(trx, grupoId);
  await desfazer(trx, linhas);
  return resposta(trx, [], linhas.map((l) => l.produtoId));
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
