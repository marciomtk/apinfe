import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import type { AppProjeto } from '../../../db/esquema.js';
import { env } from '../../../config/env.js';
import { conflito, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto } from '../../../core/http.js';
import { enviarObjeto, lerLatestPublicado, objetoExiste, r2Configurado, urlPublica, criarPasta } from '../../../core/r2.js';
import { comNovidades, compararVersoes, lerLatestYml, type LatestYml } from './latestYml.js';

/*
 * Versões dos apps Electron publicadas no R2. Ordem de publicação: os binários sobem antes
 * (PUT /arquivos) e o latest.yml por último, para nenhum app enxergar a versão nova antes
 * dos arquivos existirem.
 */

export const zPasta = z
  .string({ error: 'Campo obrigatório' })
  .trim()
  .toLowerCase()
  .max(80, 'Máximo de 80 caracteres')
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use letras minúsculas sem acento, números e hífen (ex.: atualizacao-fiscal)');

export const zNovoProjeto = z.object({ nome: zObrigatorio(120), pasta: zPasta, descricao: zTexto(500) });
export const zAlterarProjeto = z.object({ nome: zObrigatorio(120), descricao: zTexto(500) });

export const zPublicacao = z.object({
  latestYml: z.string({ error: 'Envie o latest.yml' }).min(1, 'Envie o latest.yml').max(200_000, 'latest.yml grande demais'),
  notas: zTexto(5000),
  arquivos: z.array(z.object({ nome: z.string().trim().min(1).max(255), tamanho: z.number().int().min(0) })).max(50).default([]),
});

/** Nome de arquivo enviado ao bucket: sem pastas; o latest.yml só sai pela publicação */
export const zNomeArquivo = z
  .string({ error: 'Informe o nome do arquivo' })
  .trim()
  .min(1, 'Informe o nome do arquivo')
  .max(255)
  .refine((n) => !/[\\/]/.test(n) && n !== '.' && n !== '..', 'Nome de arquivo inválido')
  .refine((n) => n !== 'latest.yml', 'O latest.yml é enviado na publicação da versão');

export function statusR2() {
  return { configurado: r2Configurado(), bucket: env.R2_BUCKET, urlPublica: env.R2_URL_PUBLICA };
}

const paraProjeto = (p: AppProjeto & { totalVersoes?: string | number | null; ultimaPublicacao?: Date | null }) => ({
  id: p.id,
  nome: p.nome,
  pasta: p.pasta,
  descricao: p.descricao,
  versaoAtual: p.versaoAtual,
  criadoEm: p.criadoEm,
  urlAtualizacao: env.R2_URL_PUBLICA ? urlPublica(p.pasta) : '',
  totalVersoes: Number(p.totalVersoes ?? 0),
  ultimaPublicacao: p.ultimaPublicacao ?? null,
});

function consultaProjetos(trx: Trx) {
  return trx
    .selectFrom('appProjetos as p')
    .selectAll('p')
    .select((eb) => [
      eb.selectFrom('appVersoes as v').select(eb.fn.countAll<string>().as('n')).whereRef('v.projetoId', '=', 'p.id').as('totalVersoes'),
      eb.selectFrom('appVersoes as v').select((sb) => sb.fn.max('v.publicadaEm').as('m')).whereRef('v.projetoId', '=', 'p.id').as('ultimaPublicacao'),
    ]);
}

export async function listarProjetos(trx: Trx) {
  const lista = await consultaProjetos(trx).orderBy('p.nome').execute();
  return lista.map(paraProjeto);
}

/** Projeto com o histórico (mais recente primeiro), sem o conteúdo dos latest.yml */
export async function obterProjeto(trx: Trx, id: string) {
  const p = await consultaProjetos(trx).where('p.id', '=', id).executeTakeFirst();
  if (!p) throw naoEncontrado('Projeto não encontrado');
  const versoes = await trx
    .selectFrom('appVersoes as v')
    .leftJoin('usuariosPlataforma as u', 'u.id', 'v.publicadaPor')
    .select(['v.id', 'v.versao', 'v.notas', 'v.arquivos', 'v.publicadaEm', 'u.nome as publicadaPor'])
    .where('v.projetoId', '=', id)
    .orderBy('v.publicadaEm', 'desc')
    .execute();
  return { ...paraProjeto(p), versoes: versoes.map((v) => ({ ...v, publicadaPor: v.publicadaPor ?? '' })) };
}

async function projetoParaAlterar(trx: Trx, id: string) {
  const p = await trx.selectFrom('appProjetos').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!p) throw naoEncontrado('Projeto não encontrado');
  return p;
}

/**
 * Cria o projeto e a pasta dele no bucket (confere que ela existe; se o R2 recusar, o projeto não é criado).
 * Se a pasta já tiver um latest.yml publicado (projeto que vinha do Gerenciador de Versão antigo, por
 * exemplo), ele entra no histórico como versão atual.
 */
export async function criarProjeto(trx: Trx, usuarioId: string, dados: z.infer<typeof zNovoProjeto>) {
  const existente = await trx.selectFrom('appProjetos').select('id').where('pasta', '=', dados.pasta).executeTakeFirst();
  if (existente) throw conflito('Já existe um projeto usando esta pasta', { pasta: 'Já existe um projeto usando esta pasta' });
  const p = await trx.insertInto('appProjetos').values(dados).returning('id').executeTakeFirstOrThrow();

  let importada: string | null = null;
  // Sem R2 configurado, o projeto é criado e a pasta fica para quando houver o bucket
  const pastaCriada = r2Configurado();
  if (pastaCriada) await criarPasta(dados.pasta);
  if (r2Configurado()) {
    let yml: string | null = null;
    let info: LatestYml | null = null;
    try {
      yml = await lerLatestPublicado(dados.pasta);
      info = yml ? lerLatestYml(yml) : null;
    } catch {
      // sem acesso ao latest.yml público (ou inválido): o projeto começa sem histórico
    }
    if (yml && info) {
      await trx
        .insertInto('appVersoes')
        .values({
          projetoId: p.id,
          versao: info.versao,
          notas: info.notas,
          arquivos: JSON.stringify(info.arquivos.map((nome) => ({ nome, tamanho: info.tamanhos[nome] ?? 0 }))),
          latestYml: yml,
          publicadaEm: info.releaseDate && !Number.isNaN(Date.parse(info.releaseDate)) ? info.releaseDate : new Date(),
          publicadaPor: usuarioId,
        })
        .execute();
      await trx.updateTable('appProjetos').set({ versaoAtual: info.versao }).where('id', '=', p.id).execute();
      importada = info.versao;
    }
  }
  return { projeto: await obterProjeto(trx, p.id), importada, pastaCriada };
}

export async function alterarProjeto(trx: Trx, id: string, dados: z.infer<typeof zAlterarProjeto>) {
  const r = await trx.updateTable('appProjetos').set(dados).where('id', '=', id).executeTakeFirst();
  if (!r.numUpdatedRows) throw naoEncontrado('Projeto não encontrado');
  return obterProjeto(trx, id);
}

/** Remove o projeto e o histórico; os arquivos no bucket ficam (os apps instalados continuam funcionando) */
export async function excluirProjeto(trx: Trx, id: string) {
  const r = await trx.deleteFrom('appProjetos').where('id', '=', id).executeTakeFirst();
  if (!r.numDeletedRows) throw naoEncontrado('Projeto não encontrado');
}

export async function pastaDoProjeto(trx: Trx, id: string) {
  const p = await trx.selectFrom('appProjetos').select('pasta').where('id', '=', id).executeTakeFirst();
  if (!p) throw naoEncontrado('Projeto não encontrado');
  return p.pasta;
}

/** Versão que os apps instalados recebem agora (latest.yml público); null = nada publicado */
export async function consultarPublicado(pasta: string) {
  const yml = await lerLatestPublicado(pasta);
  if (!yml) return { versao: null };
  try {
    return { versao: lerLatestYml(yml).versao };
  } catch (e) {
    throw requisicaoInvalida(`O latest.yml publicado é inválido: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * Publica a versão: confere o latest.yml, a ordem das versões e os instaladores no bucket;
 * grava o histórico e, por último, o latest.yml (se o envio falhar, nada fica gravado).
 */
export async function publicarVersao(trx: Trx, id: string, usuarioId: string, dados: z.infer<typeof zPublicacao>) {
  const p = await projetoParaAlterar(trx, id);
  let info: LatestYml;
  try {
    info = lerLatestYml(dados.latestYml);
  } catch (e) {
    throw requisicaoInvalida(e instanceof Error ? e.message : String(e), { latestYml: e instanceof Error ? e.message : String(e) });
  }
  const repetida = await trx.selectFrom('appVersoes').select('id').where('projetoId', '=', id).where('versao', '=', info.versao).executeTakeFirst();
  if (repetida) throw conflito(`A versão ${info.versao} já foi publicada neste projeto.`);
  if (p.versaoAtual && compararVersoes(info.versao, p.versaoAtual) <= 0)
    throw requisicaoInvalida(`A versão ${info.versao} não é maior que a atual (${p.versaoAtual}); os apps não iriam atualizar.`);

  for (const nome of info.arquivos)
    if (!(await objetoExiste(`${p.pasta}/${nome}`))) throw requisicaoInvalida(`Falta ${nome} no bucket: envie o instalador antes de publicar.`);

  const yml = comNovidades(dados.latestYml, dados.notas);
  await trx
    .insertInto('appVersoes')
    .values({ projetoId: id, versao: info.versao, notas: dados.notas, arquivos: JSON.stringify(dados.arquivos), latestYml: yml, publicadaPor: usuarioId })
    .execute();
  await trx.updateTable('appProjetos').set({ versaoAtual: info.versao }).where('id', '=', id).execute();
  await enviarObjeto(`${p.pasta}/latest.yml`, yml);
  return obterProjeto(trx, id);
}

/** Volta (ou republica) uma versão do histórico: publica de novo o latest.yml dela */
export async function tornarAtual(trx: Trx, id: string, versaoId: string) {
  const p = await projetoParaAlterar(trx, id);
  const v = await trx.selectFrom('appVersoes').select(['versao', 'latestYml']).where('id', '=', versaoId).where('projetoId', '=', id).executeTakeFirst();
  if (!v) throw naoEncontrado('Versão não encontrada');
  await trx.updateTable('appProjetos').set({ versaoAtual: v.versao }).where('id', '=', id).execute();
  await enviarObjeto(`${p.pasta}/latest.yml`, v.latestYml);
  return obterProjeto(trx, id);
}
