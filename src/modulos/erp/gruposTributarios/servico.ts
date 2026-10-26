import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto } from '../../../core/http.js';

/*
 * Grupos tributários da empresa: a tributação dos produtos num cadastro só (o produto escolhe o grupo).
 * Os códigos são conferidos nas tabelas do SPED (vigentes hoje, de saída). CSOSN ou CST ICMS: só o do regime
 * atual da empresa é exigido (Simples/MEI → CSOSN; excesso de sublimite e normal → CST), o outro é opcional.
 * O IPI é opcional: só contribuinte do IPI (indústria) informa; sem ele a nota sai sem o grupo do IPI.
 */

const zPercentual = (max = 100) => z.coerce.number({ error: 'Valor inválido' }).min(0, 'Não pode ser negativo').max(max, `Máximo de ${max}%`).default(0);

export const zGrupo = z.object({
  nome: zObrigatorio(120),
  cfopInterno: zTexto(4),
  cfopExterno: zTexto(4),
  csosn: zTexto(3),
  cstIcms: zTexto(2),
  aliquotaIcms: zPercentual(),
  cstPis: zTexto(2),
  aliquotaPis: zPercentual(),
  cstCofins: zTexto(2),
  aliquotaCofins: zPercentual(),
  cstIpi: zTexto(2),
  aliquotaIpi: zPercentual(),
  // MVA pode passar de 100% (ex.: 140% em alguns segmentos)
  mva: zPercentual(999),
  reducaoIcms: zPercentual(),
  aliquotaIcmsSt: zPercentual(),
  reducaoIcmsSt: zPercentual(),
  aliquotaFcp: zPercentual(),
  ativo: z.boolean().default(true),
});
export type DadosGrupo = z.infer<typeof zGrupo>;

const COLUNAS = [
  'id', 'nome', 'cfopInterno', 'cfopExterno', 'csosn', 'cstIcms', 'aliquotaIcms', 'cstPis', 'aliquotaPis', 'cstCofins', 'aliquotaCofins',
  'cstIpi', 'aliquotaIpi', 'mva', 'reducaoIcms', 'aliquotaIcmsSt', 'reducaoIcmsSt', 'aliquotaFcp', 'ativo',
] as const;
const NUMERICOS = ['aliquotaIcms', 'aliquotaPis', 'aliquotaCofins', 'aliquotaIpi', 'mva', 'reducaoIcms', 'aliquotaIcmsSt', 'reducaoIcmsSt', 'aliquotaFcp'] as const;

/** Numéricos chegam do banco como texto */
function publico(g: Record<(typeof COLUNAS)[number], unknown>) {
  const r: Record<string, unknown> = { ...g };
  for (const k of NUMERICOS) r[k] = Number(g[k]);
  return r;
}

/** Regime da empresa decide o campo de ICMS exigido */
export async function usaCsosn(trx: Trx) {
  const e = await trx.selectFrom('tenants').select(['regime', 'optanteMei']).where('id', '=', sql<string>`app_tenant_id()`).executeTakeFirst();
  return !e || e.regime === 'simples' || e.optanteMei;
}

export async function listarGrupos(trx: Trx) {
  const lista = await trx.selectFrom('gruposTributarios').select(COLUNAS).orderBy(sql`lower(nome)`).execute();
  return lista.map(publico);
}

/** Confere cada código na tabela do SPED (vigente hoje e, quando a tabela tem sentido, de saída) */
async function conferirCodigos(trx: Trx, d: DadosGrupo) {
  const erros: Record<string, string> = {};
  const csosn = await usaCsosn(trx);
  const obrigatorios: [keyof DadosGrupo, string][] = [
    ['cfopInterno', 'CFOP'],
    ['cfopExterno', 'CFOP (fora do estado)'],
    [csosn ? 'csosn' : 'cstIcms', csosn ? 'CSOSN' : 'CST ICMS'],
    ['cstPis', 'CST PIS'],
    ['cstCofins', 'CST COFINS'],
  ];
  for (const [campo] of obrigatorios) if (!d[campo]) erros[campo] = 'Campo obrigatório';
  if (d.cfopInterno && !d.cfopInterno.startsWith('5')) erros.cfopInterno ??= 'O CFOP dentro do estado começa por 5';
  if (d.cfopExterno && !d.cfopExterno.startsWith('6')) erros.cfopExterno ??= 'O CFOP para fora do estado começa por 6';

  // CST ICMS do SPED tem a origem na frente (0 = nacional): o grupo guarda só os 2 dígitos da tributação
  const checar: [keyof DadosGrupo, 'cfop' | 'csosn' | 'cst_icms' | 'cst_pis' | 'cst_cofins' | 'cst_ipi', (v: string) => string, boolean][] = [
    ['cfopInterno', 'cfop', (v) => v, true],
    ['cfopExterno', 'cfop', (v) => v, true],
    ['csosn', 'csosn', (v) => v, false],
    ['cstIcms', 'cst_icms', (v) => `0${v}`, false],
    ['cstPis', 'cst_pis', (v) => v, true],
    ['cstCofins', 'cst_cofins', (v) => v, true],
    ['cstIpi', 'cst_ipi', (v) => v, true],
  ];
  for (const [campo, tabela, codigo, saida] of checar) {
    const v = d[campo] as string;
    if (!v || erros[campo]) continue;
    const r = await trx
      .selectFrom('codigosFiscais')
      .select('codigo')
      .where('tabela', '=', tabela)
      .where('codigo', '=', codigo(v))
      .$if(saida, (q) => q.where('uso', 'in', ['saida', 'ambos']))
      .where('vigenciaInicio', '<=', sql<string>`current_date`)
      .where((eb) => eb.or([eb('vigenciaFim', 'is', null), eb('vigenciaFim', '>=', sql<string>`current_date`)]))
      .executeTakeFirst();
    if (!r) erros[campo] = saida ? 'Código inexistente, encerrado ou que não é de saída' : 'Código inexistente ou encerrado';
  }
  if (Object.keys(erros).length) throw requisicaoInvalida('Confira os campos do grupo tributário', erros);
}

async function conferirNome(trx: Trx, nome: string, id?: string) {
  const r = await trx
    .selectFrom('gruposTributarios')
    .select('id')
    .where(sql`lower(nome)`, '=', nome.toLowerCase())
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (r) throw conflito('Já existe um grupo tributário com este nome', { nome: 'Já existe um grupo tributário com este nome' });
}

export async function salvarGrupo(trx: Trx, id: string | null, d: DadosGrupo) {
  await conferirNome(trx, d.nome, id ?? undefined);
  await conferirCodigos(trx, d);
  const g = id
    ? await trx.updateTable('gruposTributarios').set(d).where('id', '=', id).returning(COLUNAS).executeTakeFirst()
    : await trx.insertInto('gruposTributarios').values(d).returning(COLUNAS).executeTakeFirstOrThrow();
  if (!g) throw naoEncontrado('Grupo tributário não encontrado');
  return publico(g);
}

export async function excluirGrupo(trx: Trx, id: string) {
  // Em uso por algum produto, não sai (o produto ficaria sem a tributação)
  const { n } = await trx.selectFrom('estoqueProdutos').select((eb) => eb.fn.countAll<string>().as('n')).where('grupoTributarioId', '=', id).executeTakeFirstOrThrow();
  if (Number(n)) throw conflito(`Não é possível excluir: ${Number(n) === 1 ? 'há 1 produto' : `há ${n} produtos`} com este grupo tributário. Troque o grupo deles ou inative este grupo.`);
  const r = await trx.deleteFrom('gruposTributarios').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Grupo tributário não encontrado');
}
