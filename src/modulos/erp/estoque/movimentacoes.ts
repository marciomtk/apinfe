import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zData, zTexto, zUuid } from '../../../core/http.js';
import { listarProdutos } from './produtos.js';

/*
 * Movimentações manuais de estoque (a origem do saldo: o cadastro não dá saldo inicial). Uma linha por produto;
 * a "Nova movimentação" grava várias de uma vez (ex.: um balanço) com a mesma data/descrição e o mesmo grupoId
 * (a movimentação: editar e excluir valem para o grupo inteiro), e cada produto tem o seu tipo: entrada ou saída de quantidade. O custo médio não muda aqui (só pela entrada de
 * compra). Gravar, editar e excluir aplicam ou desfazem o efeito no saldo do produto (ou da linha da grade) na
 * mesma transação — numa ida ao banco e com as travas em ordem de id, como a venda do PDV (pdv_aplicar_estoque) — e
 * só depois gravam as linhas (cada linha vai para o extrato de estoque por gatilho, 0097). A resposta traz os
 * produtos alterados para a tela atualizar o saldo.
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

/**
 * Soma no saldo as linhas novas e tira as antigas (o que mudou na movimentação), numa ida ao banco: as travas são em
 * ordem de id (produto, depois linha da grade), como na venda do PDV — uma movimentação e uma venda com os mesmos
 * produtos não se travam em ciclo. Uma entrada por produto/linha (a soma do que mudou).
 */
async function aplicarNoSaldo(trx: Trx, novas: Linha[], antigas: Linha[] = []) {
  const efeito = new Map<string, { produtoId: string; gradeId: string | null; quantidade: number }>();
  const somar = (l: Linha, sinal: 1 | -1) => {
    const chave = `${l.produtoId}|${l.gradeId ?? ''}`;
    const atual = efeito.get(chave) ?? { produtoId: l.produtoId, gradeId: l.gradeId, quantidade: 0 };
    atual.quantidade = Math.round((atual.quantidade + (l.tipo === 'entrada' ? l.quantidade : -l.quantidade) * sinal) * 1000) / 1000;
    efeito.set(chave, atual);
  };
  for (const l of antigas) somar(l, -1);
  for (const l of novas) somar(l, 1);
  const consumo = [...efeito.values()].filter((e) => e.quantidade);
  if (consumo.length) await sql`select pdv_aplicar_estoque(${JSON.stringify(consumo)}::jsonb, 1)`.execute(trx);
}

/** Kit e produto com variação (sem a linha da grade) não têm saldo próprio; a variação tem de ser do produto */
async function conferirProdutos(trx: Trx, itens: Linha[]) {
  const produtos = await trx
    .selectFrom('estoqueProdutos')
    .select(['id', 'formato'])
    .where('id', 'in', [...new Set(itens.map((l) => l.produtoId))])
    .execute();
  const gradeIds = itens.map((l) => l.gradeId).filter((g): g is string => !!g);
  const grade = gradeIds.length ? await trx.selectFrom('estoqueProdutoGrade').select(['id', 'produtoId']).where('id', 'in', gradeIds).execute() : [];
  for (const l of itens) {
    const p = produtos.find((x) => x.id === l.produtoId);
    if (!p) throw naoEncontrado('Produto não encontrado');
    if (l.gradeId) {
      if (!grade.some((g) => g.id === l.gradeId && g.produtoId === l.produtoId)) throw naoEncontrado('Variação do produto não encontrada');
      continue;
    }
    if (p.formato === 'kit') throw requisicaoInvalida('O kit não tem estoque próprio: movimente os produtos que o compõem');
    if (p.formato === 'variacao') throw requisicaoInvalida('O estoque do produto com variação fica em cada variação: informe a variação');
  }
}

const resposta = async (trx: Trx, ids: string[], produtos: string[]) => ({
  movimentacoes: await listarMovimentacoes(trx, ids),
  produtos: await listarProdutos(trx, [...new Set(produtos)]),
});

/**
 * Grava os itens no grupo (novo ou o da movimentação editada, cujas linhas antigas saem): primeiro o saldo (o que
 * mudou, com as travas em ordem), depois as linhas, na ordem da tela
 */
async function gravarItens(trx: Trx, grupoId: string, d: z.infer<typeof zMovimentacao>, antigas: (Linha & { id: string })[] = []) {
  const repetido = d.itens.find((it, i) => d.itens.findIndex((o) => o.produtoId === it.produtoId && o.gradeId === it.gradeId) !== i);
  if (repetido) throw requisicaoInvalida('O mesmo produto aparece mais de uma vez na movimentação');
  await conferirProdutos(trx, d.itens);
  await aplicarNoSaldo(trx, d.itens, antigas);
  if (antigas.length) await trx.deleteFrom('estoqueMovimentacoes').where('id', 'in', antigas.map((l) => l.id)).execute();
  const linhas = await trx
    .insertInto('estoqueMovimentacoes')
    .values(d.itens.map((it) => ({ grupoId, data: d.data, descricao: d.descricao, ...it })))
    .returning('id')
    .execute();
  return linhas.map((l) => l.id);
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

/** "Editar": a movimentação inteira (data, descrição e os produtos) — no saldo, só a diferença; as linhas antigas saem e as novas entram no mesmo grupo */
export async function editarMovimentacao(trx: Trx, grupoId: string, d: z.infer<typeof zMovimentacao>) {
  const antigas = await doGrupo(trx, grupoId);
  const ids = await gravarItens(trx, grupoId, d, antigas);
  return resposta(trx, ids, [...antigas.map((l) => l.produtoId), ...d.itens.map((i) => i.produtoId)]);
}

/** "Excluir": remove a movimentação inteira e devolve o saldo */
export async function excluirMovimentacao(trx: Trx, grupoId: string) {
  const linhas = await doGrupo(trx, grupoId);
  await aplicarNoSaldo(trx, [], linhas);
  await trx.deleteFrom('estoqueMovimentacoes').where('id', 'in', linhas.map((l) => l.id)).execute();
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
