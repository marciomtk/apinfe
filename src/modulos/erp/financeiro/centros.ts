import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { zObrigatorio, zTexto } from '../../../core/http.js';

/*
 * Centros de custo da empresa. Excluir um centro só limpa a referência nos lançamentos e rateios
 * (como na tela: o lançamento continua, sem centro de custo).
 */

export const zCentro = z.object({
  nome: zObrigatorio(120),
  /** Código livre da empresa (ex.: "ADM-01") */
  codigo: zTexto(30),
  ativo: z.boolean().default(true),
});

const publico = (c: { id: string; nome: string; codigoCentro: string; ativo: boolean }) => ({ id: c.id, nome: c.nome, codigo: c.codigoCentro, ativo: c.ativo });

export async function listarCentros(trx: Trx) {
  const lista = await trx.selectFrom('centrosCusto').select(['id', 'nome', 'codigoCentro', 'ativo']).orderBy(sql`lower(nome)`).execute();
  return lista.map(publico);
}

async function conferirNome(trx: Trx, nome: string, id?: string) {
  const r = await trx
    .selectFrom('centrosCusto')
    .select('id')
    .where(sql`lower(nome)`, '=', nome.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (r) throw conflito('Já existe um centro de custo com este nome', { nome: 'Já existe um centro de custo com este nome' });
}

export async function salvarCentro(trx: Trx, id: string | null, d: z.infer<typeof zCentro>) {
  await conferirNome(trx, d.nome, id ?? undefined);
  const valores = { nome: d.nome, codigoCentro: d.codigo, ativo: d.ativo };
  const c = id
    ? await trx.updateTable('centrosCusto').set(valores).where('id', '=', id).returning(['id', 'nome', 'codigoCentro', 'ativo']).executeTakeFirst()
    : await trx.insertInto('centrosCusto').values(valores).returning(['id', 'nome', 'codigoCentro', 'ativo']).executeTakeFirstOrThrow();
  if (!c) throw naoEncontrado('Centro de custo não encontrado');
  return publico(c);
}

export async function excluirCentro(trx: Trx, id: string) {
  // Lançamentos e rateios perdem a referência (on delete set null)
  const r = await trx.deleteFrom('centrosCusto').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Centro de custo não encontrado');
}
