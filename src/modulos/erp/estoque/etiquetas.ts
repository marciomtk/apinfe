import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto } from '../../../core/http.js';

/*
 * Modelos de etiqueta de produto (migração 0064): a folha, a etiqueta, o espaçamento e as margens, em mm, e o
 * desenho da etiqueta (campos posicionados, com fonte, estilo e alinhamento). A tela calcula colunas e linhas por
 * folha; aqui só se confere que a etiqueta cabe na folha e que os campos ficam dentro da etiqueta.
 */

const zMm = (rotulo: string, min = 0) => z.coerce.number({ error: `${rotulo} inválida` }).min(min, `${rotulo} inválida`).max(2000, `${rotulo} inválida`);

const zCampo = z.object({
  campo: z.enum(['sku', 'barra', 'barraSemNumero', 'unidade', 'descricao', 'preco', 'label1', 'label2', 'logo']),
  x: z.coerce.number().min(0),
  y: z.coerce.number().min(0),
  largura: z.coerce.number().positive(),
  altura: z.coerce.number().positive().optional(),
  fonte: z.coerce.number().min(4).max(150),
  estilo: z.enum(['normal', 'negrito', 'italico']),
  alinhamento: z.enum(['esquerda', 'centro', 'direita']),
  texto: zTexto(120).optional(),
});

export const zModeloEtiqueta = z
  .object({
    descricao: zObrigatorio(80),
    folhaLargura: zMm('Largura da folha', 10),
    folhaAltura: zMm('Altura da folha', 10),
    etiquetaLargura: zMm('Largura da etiqueta', 5),
    etiquetaAltura: zMm('Altura da etiqueta', 5),
    espacoHorizontal: zMm('Espaçamento').default(0),
    espacoVertical: zMm('Espaçamento').default(0),
    margemSuperior: zMm('Margem').default(0),
    margemEsquerda: zMm('Margem').default(0),
    campos: z.array(zCampo).max(9).default([]),
    ativo: z.boolean().default(true),
  })
  .superRefine((m, ctx) => {
    if (m.margemEsquerda + m.etiquetaLargura > m.folhaLargura + 0.01)
      ctx.addIssue({ code: 'custom', path: ['etiquetaLargura'], message: 'A etiqueta (com a margem esquerda) não cabe na largura da folha' });
    if (m.margemSuperior + m.etiquetaAltura > m.folhaAltura + 0.01)
      ctx.addIssue({ code: 'custom', path: ['etiquetaAltura'], message: 'A etiqueta (com a margem superior) não cabe na altura da folha' });
    if (new Set(m.campos.map((c) => c.campo)).size !== m.campos.length) ctx.addIssue({ code: 'custom', path: ['campos'], message: 'Campo repetido na etiqueta' });
  });

const COLUNAS = [
  'id', 'descricao', 'folhaLargura', 'folhaAltura', 'etiquetaLargura', 'etiquetaAltura', 'espacoHorizontal', 'espacoVertical',
  'margemSuperior', 'margemEsquerda', 'campos', 'ativo',
] as const;
const NUMEROS = ['folhaLargura', 'folhaAltura', 'etiquetaLargura', 'etiquetaAltura', 'espacoHorizontal', 'espacoVertical', 'margemSuperior', 'margemEsquerda'] as const;

type Linha = Record<(typeof COLUNAS)[number], unknown>;
const paraModelo = (l: Linha) => ({ ...l, ...Object.fromEntries(NUMEROS.map((k) => [k, Number(l[k])])) });

export async function listarModelos(trx: Trx) {
  const linhas = await trx.selectFrom('etiquetaModelos').select(COLUNAS).orderBy(sql`lower(descricao)`).execute();
  return linhas.map((l) => paraModelo(l as Linha));
}

export async function salvarModelo(trx: Trx, id: string | null, d: z.infer<typeof zModeloEtiqueta>) {
  const repetido = await trx
    .selectFrom('etiquetaModelos')
    .select('id')
    .where(sql`lower(descricao)`, '=', d.descricao.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (repetido) throw conflito('Já existe um modelo de etiqueta com esta descrição', { descricao: 'Já existe um modelo com esta descrição' });
  const fora = d.campos.find((c) => c.x > d.etiquetaLargura || c.y > d.etiquetaAltura);
  if (fora) throw requisicaoInvalida('Há campo fora da etiqueta: arraste para dentro dela');
  const valores = { ...d, campos: JSON.stringify(d.campos) };
  const r = id
    ? await trx.updateTable('etiquetaModelos').set(valores).where('id', '=', id).returning(COLUNAS).executeTakeFirst()
    : await trx.insertInto('etiquetaModelos').values(valores).returning(COLUNAS).executeTakeFirstOrThrow();
  if (!r) throw naoEncontrado('Modelo de etiqueta não encontrado');
  return paraModelo(r as Linha);
}

export async function excluirModelo(trx: Trx, id: string) {
  const r = await trx.deleteFrom('etiquetaModelos').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Modelo de etiqueta não encontrado');
}
