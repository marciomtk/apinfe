import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zUuid } from '../../../core/http.js';

/*
 * Categorias financeiras (plano de contas) da empresa. Regras (iguais às da tela):
 *  - 1º nível = grupos do DRE; só as categorias abaixo dele recebem lançamentos;
 *  - a descrição não repete no mesmo nível; a categoria de cima precisa ser do mesmo tipo;
 *  - categoria do DRE (plano padrão) ou ligada a uma operação automática não se exclui direto:
 *    migra-se para outra (que herda os vínculos) e então ela é removida;
 *  - ao remover, as categorias de dentro sobem um nível.
 */

export const zNovaCategoria = z.object({
  tipo: z.enum(['receita', 'despesa'], { error: 'Tipo inválido' }),
  nome: zObrigatorio(120),
  paiId: zUuid.nullish().or(z.literal('').transform(() => null)),
});

export const zAlterarCategoria = zNovaCategoria.omit({ tipo: true });

export const zCategoriasPadrao = z
  .array(z.object({ operacao: z.string().regex(/^[a-z][a-z-]*$/, 'Operação inválida').max(60), categoriaId: zUuid.nullish().or(z.literal('').transform(() => null)) }))
  .max(100);

type Linha = { id: string; nome: string; tipo: 'receita' | 'despesa'; paiId: string | null; dre: boolean };

export async function listarCategorias(trx: Trx) {
  const categorias = await trx.selectFrom('categoriasFinanceiras').select(['id', 'nome', 'tipo', 'paiId', 'dre']).orderBy('tipo').orderBy(sql`lower(nome)`).execute();
  return categorias;
}

export async function listarPadrao(trx: Trx) {
  const v = await trx.selectFrom('categoriasPadrao').select(['operacao', 'categoriaId']).orderBy('operacao').execute();
  // Mesmo formato do front: id = operação
  return v.map((x) => ({ id: x.operacao, categoriaId: x.categoriaId ?? '' }));
}

async function todas(trx: Trx): Promise<Linha[]> {
  return trx.selectFrom('categoriasFinanceiras').select(['id', 'nome', 'tipo', 'paiId', 'dre']).execute();
}

/** Ids da categoria e de todas as de dentro dela */
function descendentes(lista: Linha[], id: string): string[] {
  return [id, ...lista.filter((c) => c.paiId === id).flatMap((c) => descendentes(lista, c.id))];
}

function conferirNome(lista: Linha[], tipo: string, paiId: string | null, nome: string, id?: string) {
  if (lista.some((c) => c.id !== id && c.tipo === tipo && c.paiId === paiId && c.nome.trim().toLowerCase() === nome.trim().toLowerCase()))
    throw conflito('Já existe uma categoria com esta descrição neste nível', { nome: 'Já existe uma categoria com esta descrição neste nível' });
}

function conferirPai(lista: Linha[], tipo: string, paiId: string | null) {
  if (!paiId) return;
  const pai = lista.find((c) => c.id === paiId);
  if (!pai) throw requisicaoInvalida('Categoria de cima não encontrada', { paiId: 'Escolha uma categoria da lista' });
  if (pai.tipo !== tipo) throw requisicaoInvalida('A categoria de cima precisa ser do mesmo tipo', { paiId: 'Escolha uma categoria do mesmo tipo' });
}

export async function criarCategoria(trx: Trx, d: z.infer<typeof zNovaCategoria>) {
  const lista = await todas(trx);
  const paiId = d.paiId ?? null;
  conferirPai(lista, d.tipo, paiId);
  conferirNome(lista, d.tipo, paiId, d.nome);
  return trx.insertInto('categoriasFinanceiras').values({ tipo: d.tipo, nome: d.nome, paiId }).returning(['id', 'nome', 'tipo', 'paiId', 'dre']).executeTakeFirstOrThrow();
}

export async function alterarCategoria(trx: Trx, id: string, d: z.infer<typeof zAlterarCategoria>) {
  const lista = await todas(trx);
  const atual = lista.find((c) => c.id === id);
  if (!atual) throw naoEncontrado('Categoria não encontrada');
  const paiId = d.paiId ?? null;
  // Os grupos do DRE (1º nível do plano padrão) organizam os relatórios: ficam como estão
  if (atual.dre && !atual.paiId && (paiId !== null || d.nome !== atual.nome))
    throw requisicaoInvalida('Os grupos do DRE (1º nível do plano padrão) não podem ser renomeados nem movidos');
  if (paiId && descendentes(lista, id).includes(paiId))
    throw requisicaoInvalida('Uma categoria não pode ficar dentro dela mesma', { paiId: 'Escolha outra categoria' });
  conferirPai(lista, atual.tipo, paiId);
  conferirNome(lista, atual.tipo, paiId, d.nome, id);
  return trx.updateTable('categoriasFinanceiras').set({ nome: d.nome, paiId }).where('id', '=', id).returning(['id', 'nome', 'tipo', 'paiId', 'dre']).executeTakeFirstOrThrow();
}

/** Remove a categoria (as de dentro sobem um nível) */
async function remover(trx: Trx, atual: Linha) {
  await trx.updateTable('categoriasFinanceiras').set({ paiId: atual.paiId }).where('paiId', '=', atual.id).execute();
  await trx.deleteFrom('categoriasFinanceiras').where('id', '=', atual.id).execute();
}

export async function excluirCategoria(trx: Trx, id: string) {
  const atual = (await todas(trx)).find((c) => c.id === id);
  if (!atual) throw naoEncontrado('Categoria não encontrada');
  if (atual.dre) throw conflito('Categoria do DRE: migre os lançamentos para outra categoria antes de excluir');
  const padrao = await trx.selectFrom('categoriasPadrao').select('operacao').where('categoriaId', '=', id).executeTakeFirst();
  if (padrao) throw conflito('Categoria padrão de uma operação automática: migre para outra categoria antes de excluir');
  await remover(trx, atual);
}

/**
 * Migra a categoria para outra: a nova herda as operações automáticas, os lançamentos e os rateios, e a
 * antiga é removida. A nova precisa receber lançamentos (fora do 1º nível) e ser do mesmo tipo.
 */
export async function migrarCategoria(trx: Trx, id: string, para: string) {
  const lista = await todas(trx);
  const atual = lista.find((c) => c.id === id);
  const nova = lista.find((c) => c.id === para);
  if (!atual) throw naoEncontrado('Categoria não encontrada');
  if (!nova) throw requisicaoInvalida('Categoria de destino não encontrada', { para: 'Escolha uma categoria da lista' });
  if (nova.tipo !== atual.tipo) throw requisicaoInvalida('A categoria de destino precisa ser do mesmo tipo', { para: 'Escolha uma categoria do mesmo tipo' });
  if (!nova.paiId) throw requisicaoInvalida('Escolha uma categoria que receba lançamentos (fora do 1º nível)', { para: 'Escolha uma subcategoria' });
  if (descendentes(lista, id).includes(para)) throw requisicaoInvalida('A categoria de destino não pode estar dentro da que será removida', { para: 'Escolha outra categoria' });
  await trx.updateTable('categoriasPadrao').set({ categoriaId: para }).where('categoriaId', '=', id).execute();
  // Lançamentos e linhas de rateio passam para a nova categoria
  await trx.updateTable('lancamentos').set({ categoriaId: para }).where('categoriaId', '=', id).execute();
  await trx.updateTable('lancamentoRateios').set({ categoriaId: para }).where('categoriaId', '=', id).execute();
  await remover(trx, atual);
}

export async function salvarPadrao(trx: Trx, vinculos: z.infer<typeof zCategoriasPadrao>) {
  const lista = await todas(trx);
  for (const v of vinculos) {
    if (v.categoriaId) {
      const c = lista.find((x) => x.id === v.categoriaId);
      if (!c) throw requisicaoInvalida('Categoria não encontrada', { [v.operacao]: 'Escolha uma categoria da lista' });
      if (!c.paiId) throw requisicaoInvalida('Escolha uma categoria que receba lançamentos (fora do 1º nível)', { [v.operacao]: 'Escolha uma subcategoria' });
    }
    await trx
      .insertInto('categoriasPadrao')
      .values({ operacao: v.operacao, categoriaId: v.categoriaId ?? null })
      .onConflict((oc) => oc.columns(['tenantId', 'operacao']).doUpdateSet({ categoriaId: v.categoriaId ?? null }))
      .execute();
  }
  return listarPadrao(trx);
}
