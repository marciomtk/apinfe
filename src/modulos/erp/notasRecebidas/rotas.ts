import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NFE_GerarDanfe } from '@nfewizard/danfe';
import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { pemDoCertificadoA1 } from '../../../core/certificado.js';
import { decifrar } from '../../../core/cifra.js';
import { ErroApi, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zData, zPaginacao } from '../../../core/http.js';
import { comTenant, type Trx } from '../../../db/contexto.js';
import { tagXml } from '../../../util.js';
import { distribuir, manifestar, manifestarCiencia, codigoUf, EVENTOS_MANIFESTACAO, type DocDistribuido, type Pem, type TipoManifestacao } from './sefaz.js';

/**
 * /api/notas-recebidas — NF-e emitidas por fornecedores contra o CNPJ da empresa ("Importar automaticamente"
 * da compra), buscadas na SEFAZ com o certificado A1 da empresa. A SEFAZ entrega o resumo; com a Ciência da
 * Operação (manifestada aqui, automaticamente) libera o XML completo, que o front importa como o XML manual.
 *
 * Limites da SEFAZ (por CNPJ, somando todos os sistemas que usam o certificado): sem documento novo (137) ou
 * com a fila esgotada, 1 hora até a próxima busca por NSU; consumo indevido (656) bloqueia tudo por 1 hora.
 */
export const notasRecebidasRotas = Router();

const ESPERA_MS = 60 * 60 * 1000;
/** Lotes de até 50 documentos por chamada; limita para não segurar a requisição */
const MAX_LOTES = 10;
const CIENCIA_POR_LOTE = 20;
/** Ciência registrada (135/136) ou já registrada antes (573 — duplicidade de evento) */
const CIENCIA_OK = ['135', '136', '573'];

/** Consultas pela chave numa busca automática: a SEFAZ limita a consulta por chave (~20 por hora por CNPJ) */
const MAX_POR_CHAVE = 15;
/** Depois da ciência a SEFAZ leva alguns segundos para liberar o XML completo */
const ESPERA_LIBERACAO_MS = 10_000;

const aguarde = (mensagem: string) => new ErroApi(429, mensagem, 'aguarde');
/** Dia de hoje em Brasília (AAAA-MM-DD) */
const hojeBr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const horaBr = (d: Date) => d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Uma busca por vez por empresa (o NSU e os limites da SEFAZ não aceitam consultas em paralelo) */
const emAndamento = new Map<string, Promise<unknown>>();
function umaPorVez<T>(empresaId: string, fn: () => Promise<T>): Promise<T> {
  const anterior = emAndamento.get(empresaId) ?? Promise.resolve();
  const atual = anterior.catch(() => undefined).then(fn);
  emAndamento.set(empresaId, atual);
  atual.finally(() => emAndamento.get(empresaId) === atual && emAndamento.delete(empresaId)).catch(() => undefined);
  return atual;
}

interface Contexto {
  pem: Pem;
  cnpj: string;
  uf: string;
}

/** Certificado (aberto), CNPJ e UF da empresa — tudo que a SEFAZ pede */
async function contexto(trx: Trx): Promise<Contexto> {
  const c = await trx.selectFrom('certificadosDigitais').select(['pfxCifrado', 'senhaCifrada', 'cnpjTitular', 'validoAte']).executeTakeFirst();
  if (!c) throw requisicaoInvalida('Configure o certificado digital A1 da empresa para buscar as notas na SEFAZ');
  if (c.validoAte.getTime() < Date.now()) throw requisicaoInvalida(`O certificado digital venceu em ${c.validoAte.toLocaleDateString('pt-BR')}. Envie um certificado válido.`);
  const t = await trx.selectFrom('tenants').select(['documento', 'tipoPessoa', 'uf']).executeTakeFirstOrThrow();
  const cnpj = t.tipoPessoa === 'juridica' && t.documento.length === 14 ? t.documento : c.cnpjTitular;
  if (!/^\d{14}$/.test(cnpj)) throw requisicaoInvalida('A busca de notas na SEFAZ precisa do CNPJ da empresa');
  const uf = t.uf || '';
  if (!codigoUf(uf)) throw requisicaoInvalida('Informe a UF da empresa (Configurações > Dados da empresa) para buscar as notas na SEFAZ');
  let pem: Pem;
  try {
    pem = pemDoCertificadoA1(Buffer.from(decifrar(c.pfxCifrado), 'base64'), decifrar(c.senhaCifrada));
  } catch {
    throw requisicaoInvalida('Não foi possível abrir o certificado digital. Envie o certificado de novo.');
  }
  return { pem, cnpj, uf };
}

async function lerEstado(trx: Trx, empresaId: string) {
  await trx.insertInto('nfeDistribuicao').values({ empresaId }).onConflict((oc) => oc.column('empresaId').doNothing()).execute();
  return trx.selectFrom('nfeDistribuicao').selectAll().executeTakeFirstOrThrow();
}

function conferirBloqueio(estado: { bloqueadoAte: Date | null }) {
  if (estado.bloqueadoAte && estado.bloqueadoAte.getTime() > Date.now())
    throw aguarde(`A SEFAZ bloqueou as consultas por excesso de tentativas. Tente de novo depois de ${horaBr(estado.bloqueadoAte)}.`);
}

/** Resumo, nota completa ou evento (cancelamento) → linha da nota */
async function guardar(trx: Trx, empresaId: string, doc: DocDistribuido) {
  const chave = tagXml(doc.xml, 'chNFe');
  if (!chave || !/^\d{44}$/.test(chave)) return;
  const atual = await trx.selectFrom('notasRecebidas').select(['situacao']).where('chave', '=', chave).executeTakeFirst();

  if (doc.schema.startsWith('resNFe') || doc.schema.startsWith('procNFe')) {
    const completa = doc.schema.startsWith('procNFe');
    // O resumo que chega depois não troca a nota completa
    if (!completa && atual?.situacao === 'completa') return;
    // No procNFe o primeiro CNPJ/xNome é o do emitente (emit vem antes de dest)
    const dados = {
      situacao: completa ? ('completa' as const) : ('resumo' as const),
      cnpjEmitente: tagXml(doc.xml, 'CNPJ') ?? tagXml(doc.xml, 'CPF') ?? '',
      nomeEmitente: tagXml(doc.xml, 'xNome') ?? '',
      numero: completa ? (tagXml(doc.xml, 'nNF') ?? '') : String(Number(chave.slice(25, 34))),
      valor: Number(tagXml(doc.xml, 'vNF') ?? 0),
      dataEmissao: tagXml(doc.xml, 'dhEmi') ? new Date(tagXml(doc.xml, 'dhEmi')!) : null,
      // cSitNFe do resumo: 1 = autorizada, 3 = cancelada
      ...(tagXml(doc.xml, 'cSitNFe') === '3' ? { cancelada: true } : {}),
      xml: doc.xml,
      atualizadoEm: new Date(),
    };
    await trx
      .insertInto('notasRecebidas')
      .values({ empresaId, chave, cienciaEm: null, ...dados })
      .onConflict((oc) => oc.columns(['empresaId', 'chave']).doUpdateSet(dados))
      .execute();
  } else if (tagXml(doc.xml, 'tpEvento') === '110111') {
    // Cancelamento pelo emissor
    await trx
      .insertInto('notasRecebidas')
      .values({ empresaId, chave, cancelada: true, valor: 0, dataEmissao: null, cienciaEm: null, numero: String(Number(chave.slice(25, 34))) })
      .onConflict((oc) => oc.columns(['empresaId', 'chave']).doUpdateSet({ cancelada: true, atualizadoEm: new Date() }))
      .execute();
  }
}

export type Abrir = <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>;

/** Ciência registrada: libera o XML; vira a manifestação da nota se ela ainda não tiver outra */
async function marcarCiencia(trx: Trx, chaves: string[]) {
  const agora = new Date();
  await trx.updateTable('notasRecebidas').set({ cienciaEm: agora }).where('chave', 'in', chaves).where('cienciaEm', 'is', null).execute();
  await trx.updateTable('notasRecebidas').set({ manifestacao: '210210', manifestacaoEm: agora }).where('chave', 'in', chaves).where('manifestacao', 'is', null).execute();
}

/** Ciência nas chaves (em lotes de 20); marca as aceitas */
async function ciencia(abrir: Abrir, ctx: Contexto, chaves: string[]) {
  const resultados: { chave: string; cStat: string; xMotivo: string }[] = [];
  for (let i = 0; i < chaves.length; i += CIENCIA_POR_LOTE) {
    const lote = await manifestarCiencia(ctx.pem, ctx.cnpj, chaves.slice(i, i + CIENCIA_POR_LOTE));
    resultados.push(...lote);
    const ok = lote.filter((r) => CIENCIA_OK.includes(r.cStat)).map((r) => r.chave);
    if (ok.length) await abrir((trx) => marcarCiencia(trx, ok));
  }
  return resultados;
}

/** Busca na SEFAZ tudo que chegou desde o último NSU e manifesta ciência nos resumos novos */
export async function sincronizar(abrir: Abrir, empresaId: string, { comCiencia = true } = {}) {
  const { ctx, estado } = await abrir(async (trx) => ({ ctx: await contexto(trx), estado: await lerEstado(trx, empresaId) }));
  conferirBloqueio(estado);
  if (estado.proximaConsulta && estado.proximaConsulta.getTime() > Date.now())
    throw aguarde(`Não há notas novas na SEFAZ desde a última busca. A SEFAZ só permite buscar de novo depois de ${horaBr(estado.proximaConsulta)}.`);

  let ultNsu = estado.ultNsu;
  let maxNsu = estado.maxNsu;
  let documentos = 0;
  let proxima: Date | null = null;
  let retorno = '';
  for (let lote = 0; lote < MAX_LOTES; lote++) {
    const ret = await distribuir(ctx.pem, ctx.cnpj, ctx.uf, { ultNSU: ultNsu });
    retorno = `${ret.cStat} - ${ret.xMotivo}`;
    if (ret.cStat === '656') {
      const ate = new Date(Date.now() + ESPERA_MS);
      await abrir((trx) => trx.updateTable('nfeDistribuicao').set({ bloqueadoAte: ate, ultimaConsulta: new Date(), ultimoRetorno: retorno }).execute());
      throw aguarde(`A SEFAZ bloqueou as consultas por excesso de tentativas (${ret.xMotivo}). Tente de novo depois de ${horaBr(ate)}.`);
    }
    if (!['137', '138'].includes(ret.cStat)) {
      await abrir((trx) => trx.updateTable('nfeDistribuicao').set({ ultimaConsulta: new Date(), ultimoRetorno: retorno }).execute());
      throw new ErroApi(422, `SEFAZ: ${ret.xMotivo} (${ret.cStat})`, 'rejeicao_sefaz');
    }
    ultNsu = ret.ultNSU || ultNsu;
    maxNsu = ret.maxNSU || maxNsu;
    const esgotou = ret.cStat === '137' || BigInt(ultNsu) >= BigInt(maxNsu || '0');
    if (esgotou) proxima = new Date(Date.now() + ESPERA_MS);
    const docs = ret.cStat === '138' ? ret.docs : [];
    documentos += docs.length;
    await abrir(async (trx) => {
      for (const d of docs) await guardar(trx, empresaId, d);
      await trx
        .updateTable('nfeDistribuicao')
        // Retorno positivo (137/138): a busca do dia está feita, manual ou automática
        .set({ ultNsu, maxNsu, proximaConsulta: proxima, ultimaConsulta: new Date(), ultimoRetorno: retorno, automaticaEm: hojeBr() })
        .execute();
    });
    if (esgotou) break;
  }

  const pendentes = await abrir((trx) =>
    trx.selectFrom('notasRecebidas').select('chave').where('situacao', '=', 'resumo').where('cancelada', '=', false).where('cienciaEm', 'is', null).where('manifestacao', 'is', null).execute(),
  );
  const ciencias = comCiencia && pendentes.length ? await ciencia(abrir, ctx, pendentes.map((p) => p.chave)) : [];
  return { documentos, ciencias: ciencias.length, proximaConsulta: proxima };
}

/**
 * XML completo das notas que já têm a ciência mas só o resumo, pela chave (as mais recentes primeiro, até `limite`).
 * As que ficarem para trás chegam sozinhas na próxima busca por NSU: depois da ciência, a SEFAZ também
 * coloca o procNFe na fila de distribuição do destinatário.
 */
async function baixarCompletas(abrir: Abrir, empresaId: string, ctx: Contexto, limite: number) {
  const chaves = await abrir((trx) =>
    trx
      .selectFrom('notasRecebidas')
      .select('chave')
      .where('situacao', '=', 'resumo')
      .where('cancelada', '=', false)
      .where('cienciaEm', 'is not', null)
      .where((eb) => eb.or([eb('manifestacao', 'is', null), eb('manifestacao', 'in', ['210200', '210210'])]))
      .orderBy(sql`data_emissao desc nulls last`)
      .limit(limite)
      .execute(),
  );
  let baixadas = 0;
  for (const { chave } of chaves) {
    const ret = await distribuir(ctx.pem, ctx.cnpj, ctx.uf, { chave });
    if (ret.cStat === '656') {
      const ate = new Date(Date.now() + ESPERA_MS);
      await abrir((trx) => trx.updateTable('nfeDistribuicao').set({ bloqueadoAte: ate, ultimoRetorno: `${ret.cStat} - ${ret.xMotivo}` }).execute());
      break;
    }
    if (ret.cStat !== '138') continue;
    await abrir(async (trx) => {
      for (const d of ret.docs) await guardar(trx, empresaId, d);
    });
    if (ret.docs.some((d) => d.schema.startsWith('procNFe'))) baixadas++;
  }
  return baixadas;
}

/* ---------- Busca automática (uma vez por dia, disparada pelo primeiro acesso) ---------- */

/** Empresas cuja busca do dia já está resolvida (feita ou desligada): o acesso seguinte nem consulta o banco */
const resolvidoHoje = new Map<string, string>();
const buscando = new Set<string>();
/** Mínimo entre duas tentativas automáticas sem sucesso no mesmo dia */
const INTERVALO_TENTATIVAS_MS = 60 * 60 * 1000;

/**
 * Chamada no login e na sessão retomada (sem esperar a resposta): se a empresa ligou a busca automática e ainda
 * não houve retorno positivo da SEFAZ hoje, busca as notas novas (NSU), manifesta a ciência nos resumos e baixa
 * os XML. Sem polling: milhares de empresas não ficam consultando a SEFAZ (nem a API) o dia todo.
 */
export function buscaAutomaticaDoDia(empresaId: string, usuarioId?: string) {
  const hoje = hojeBr();
  if (resolvidoHoje.get(empresaId) === hoje || buscando.has(empresaId)) return;
  buscando.add(empresaId);
  executarBuscaAutomatica(empresaId, usuarioId, hoje)
    .catch((e) => console.error(`Busca automática de NF-e (${empresaId}):`, e))
    .finally(() => buscando.delete(empresaId));
}

async function executarBuscaAutomatica(empresaId: string, usuarioId: string | undefined, hoje: string) {
  const abrir: Abrir = (fn) => comTenant(empresaId, usuarioId, fn);
  const estado = await abrir((trx) => lerEstado(trx, empresaId));
  if (!estado.automatica || estado.automaticaEm === hoje) {
    resolvidoHoje.set(empresaId, hoje);
    return;
  }
  const agora = Date.now();
  // Espera pedida pela SEFAZ (137/656) ou tentativa recente sem sucesso: um acesso mais tarde tenta de novo
  if ((estado.bloqueadoAte?.getTime() ?? 0) > agora || (estado.proximaConsulta?.getTime() ?? 0) > agora) return;
  if ((estado.automaticaTentativa?.getTime() ?? 0) > agora - INTERVALO_TENTATIVAS_MS) return;
  const anotar = (automaticaRetorno: string) =>
    abrir((trx) => trx.updateTable('nfeDistribuicao').set({ automaticaTentativa: new Date(), automaticaRetorno }).execute());
  await anotar('Buscando…');

  try {
    const r = await umaPorVez(empresaId, async () => {
      const sinc = await sincronizar(abrir, empresaId);
      const ctx = await abrir((trx) => contexto(trx));
      if (sinc.ciencias) await new Promise((ok) => setTimeout(ok, ESPERA_LIBERACAO_MS));
      const xmls = await baixarCompletas(abrir, empresaId, ctx, MAX_POR_CHAVE);
      return { ...sinc, xmls };
    });
    resolvidoHoje.set(empresaId, hoje);
    await anotar(
      r.documentos || r.xmls
        ? `${r.documentos} documento(s) recebido(s), ${r.ciencias} ciência(s) registrada(s), ${r.xmls} XML(s) baixado(s)`
        : 'Nenhuma nota nova',
    );
  } catch (e) {
    await anotar(e instanceof Error ? e.message : 'Falha na busca').catch(() => undefined);
  }
}

/** XML completo da nota: se só houver o resumo, manifesta a ciência e consulta pela chave */
export async function xmlCompleto(abrir: Abrir, empresaId: string, chave: string) {
  const ler = () =>
    abrir((trx) => trx.selectFrom('notasRecebidas').select(['situacao', 'xml', 'cancelada', 'cienciaEm', 'manifestacao']).where('chave', '=', chave).executeTakeFirst());
  let nota = await ler();
  if (nota?.situacao === 'completa') return { xml: nota.xml, origem: 'local' as const }; // já baixada: não consulta a SEFAZ
  if (nota?.cancelada) throw requisicaoInvalida('Esta nota foi cancelada pelo fornecedor');
  if (nota?.manifestacao === '210220' || nota?.manifestacao === '210240')
    throw requisicaoInvalida('A nota foi manifestada como desconhecida ou não realizada: a SEFAZ não libera o XML');

  const { ctx, estado } = await abrir(async (trx) => ({ ctx: await contexto(trx), estado: await lerEstado(trx, empresaId) }));
  conferirBloqueio(estado);
  const consultar = async () => {
    const ret = await distribuir(ctx.pem, ctx.cnpj, ctx.uf, { chave });
    if (ret.cStat === '656') {
      const ate = new Date(Date.now() + ESPERA_MS);
      await abrir((trx) => trx.updateTable('nfeDistribuicao').set({ bloqueadoAte: ate, ultimoRetorno: `${ret.cStat} - ${ret.xMotivo}` }).execute());
      throw aguarde(`A SEFAZ bloqueou as consultas por excesso de tentativas. Tente de novo depois de ${horaBr(ate)}.`);
    }
    if (ret.cStat === '138') await abrir(async (trx) => { for (const d of ret.docs) await guardar(trx, empresaId, d); });
    else if (ret.cStat !== '137') throw new ErroApi(422, `SEFAZ: ${ret.xMotivo} (${ret.cStat})`, 'rejeicao_sefaz');
    return ler();
  };

  // Ciência antes (sem ela a SEFAZ só devolve o resumo); a liberação do XML costuma levar alguns segundos
  let fezCiencia = false;
  if (!nota?.cienciaEm && !nota?.manifestacao) {
    const [r] = await ciencia(abrir, ctx, [chave]);
    if (!CIENCIA_OK.includes(r.cStat)) throw new ErroApi(422, `SEFAZ recusou a ciência da operação: ${r.xMotivo} (${r.cStat})`, 'rejeicao_sefaz');
    fezCiencia = true;
    await new Promise((ok) => setTimeout(ok, 5000));
  }
  nota = await consultar();
  // Chave nova (baixada pela chave): a linha só nasce na consulta, depois da ciência
  if (fezCiencia && nota && !nota.cienciaEm) {
    await abrir((trx) => marcarCiencia(trx, [chave]));
    nota = await ler();
  }
  if (nota?.situacao === 'completa') return { xml: nota.xml, origem: 'sefaz' as const };
  return { pendente: true as const };
}

/** Dígito verificador da chave (módulo 11, pesos 2 a 9 da direita para a esquerda) */
function dvChave(c: string) {
  let soma = 0;
  for (let i = 42, peso = 2; i >= 0; i--, peso = peso === 9 ? 2 : peso + 1) soma += Number(c[i]) * peso;
  const resto = soma % 11;
  return resto < 2 ? 0 : 11 - resto;
}
const zChave = z
  .string()
  .transform((v) => v.replace(/\D/g, ''))
  .refine((c) => /^\d{44}$/.test(c), 'A chave de acesso tem 44 números')
  .refine((c) => dvChave(c) === Number(c[43]), 'Chave de acesso inválida (o dígito verificador não confere)')
  .refine((c) => c.slice(20, 22) === '55', 'A busca pela chave só vale para NF-e (modelo 55)');
/** Chave da URL: erro com o motivo na mensagem (a tela mostra a mensagem, não o campo) */
function lerChave(v: unknown) {
  const r = zChave.safeParse(v);
  if (!r.success) throw requisicaoInvalida(r.error.issues[0]?.message ?? 'Chave de acesso inválida', { chave: r.error.issues[0]?.message ?? '' });
  return r.data;
}

// GET /api/notas-recebidas?pagina&limite&busca → { certificado, estado, itens, total }
notasRecebidasRotas.get('/', async (req, res) => {
  const f = validar(
    zPaginacao.extend({
      busca: z.string().trim().max(100).optional(),
      /** Emissão (AAAA-MM-DD, inclusive) */
      inicio: zData.optional(),
      fim: zData.optional(),
      /** pendente = sem manifestação conclusiva (nenhuma ou só a ciência) */
      manifestacao: z.enum(['pendente', '210200', '210210', '210220', '210240']).optional(),
    }),
    req.query,
  );
  res.json(
    await noTenant(req, async (trx) => {
      const cert = await trx.selectFrom('certificadosDigitais').select(['validoAte']).executeTakeFirst();
      const estado = await trx.selectFrom('nfeDistribuicao').select(['proximaConsulta', 'bloqueadoAte', 'ultimaConsulta', 'ultimoRetorno']).executeTakeFirst();
      let q = trx.selectFrom('notasRecebidas');
      if (f.inicio) q = q.where('dataEmissao', '>=', new Date(`${f.inicio}T00:00:00-03:00`));
      if (f.fim) q = q.where('dataEmissao', '<', new Date(new Date(`${f.fim}T00:00:00-03:00`).getTime() + 86_400_000));
      if (f.busca) {
        const termo = `%${f.busca}%`;
        const digitos = f.busca.replace(/\D/g, '');
        q = q.where((eb) =>
          eb.or([
            eb('nomeEmitente', 'ilike', termo),
            eb('numero', '=', f.busca!),
            ...(digitos.length >= 4 ? [eb('cnpjEmitente', 'like', `%${digitos}%`), eb('chave', 'like', `%${digitos}%`)] : []),
          ]),
        );
      }
      // Contagem das abas: com o período e a pesquisa, sem a aba
      const porManifestacao = await q.select(['manifestacao', sql<string>`count(*)`.as('n')]).groupBy('manifestacao').execute();
      const contar = (m: string | null) => Number(porManifestacao.find((p) => p.manifestacao === m)?.n ?? 0);
      const contagens = {
        pendente: contar(null) + contar('210210'),
        '210200': contar('210200'),
        '210210': contar('210210'),
        '210220': contar('210220'),
        '210240': contar('210240'),
        todas: porManifestacao.reduce((t, p) => t + Number(p.n), 0),
      };
      if (f.manifestacao === 'pendente') q = q.where((eb) => eb.or([eb('manifestacao', 'is', null), eb('manifestacao', '=', '210210')]));
      else if (f.manifestacao) q = q.where('manifestacao', '=', f.manifestacao);
      const [itens, total] = await Promise.all([
        q
          .select(['chave', 'situacao', 'cnpjEmitente', 'nomeEmitente', 'numero', 'valor', 'dataEmissao', 'cancelada', 'cienciaEm', 'manifestacao', 'manifestacaoEm', 'manifestacaoJustificativa', 'recebidaEm'])
          .orderBy(sql`data_emissao desc nulls last`)
          .orderBy('chave')
          .limit(f.limite)
          .offset((f.pagina - 1) * f.limite)
          .execute(),
        q.select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow(),
      ]);
      return {
        certificado: cert ? (cert.validoAte.getTime() < Date.now() ? 'vencido' : 'valido') : 'ausente',
        estado: estado ?? null,
        itens: itens.map((n) => ({ ...n, valor: Number(n.valor) })),
        total: Number(total.n),
        contagens,
      };
    }),
  );
});

const configuracao = (trx: Trx, empresaId: string) =>
  lerEstado(trx, empresaId).then((e) => ({
    automatica: e.automatica,
    automaticaEm: e.automaticaEm,
    automaticaTentativa: e.automaticaTentativa,
    automaticaRetorno: e.automaticaRetorno,
    ultimaConsulta: e.ultimaConsulta,
    ultimoRetorno: e.ultimoRetorno,
  }));

// GET /api/notas-recebidas/configuracao → busca automática (ligada?) e como foi a última
notasRecebidasRotas.get('/configuracao', async (req, res) => {
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  res.json(await noTenant(req, (trx) => configuracao(trx, u.tenantId)));
});

// PUT /api/notas-recebidas/configuracao { automatica } → só o administrador; ligar já dispara a busca do dia
notasRecebidasRotas.put('/configuracao', exigirAdministrador, async (req, res) => {
  const { automatica } = validar(z.object({ automatica: z.boolean() }), req.body);
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const r = await noTenant(req, async (trx) => {
    await lerEstado(trx, u.tenantId);
    await trx.updateTable('nfeDistribuicao').set({ automatica }).execute();
    return configuracao(trx, u.tenantId);
  });
  resolvidoHoje.delete(u.tenantId);
  if (automatica) buscaAutomaticaDoDia(u.tenantId, u.id);
  res.json(r);
});

// POST /api/notas-recebidas/sincronizar → { documentos, ciencias, proximaConsulta }
notasRecebidasRotas.post('/sincronizar', async (req, res) => {
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const abrir: Abrir = (fn) => noTenant(req, fn);
  res.json(await umaPorVez(u.tenantId, () => sincronizar(abrir, u.tenantId)));
});

// POST /api/notas-recebidas/:chave/baixar → 200 { xml, origem: local|sefaz } | 202 { pendente: true } (a SEFAZ ainda não liberou).
// Vale também para uma chave que ainda não está na lista ("Baixar XML pela chave").
notasRecebidasRotas.post('/:chave/baixar', async (req, res) => {
  const chave = lerChave(req.params.chave);
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const abrir: Abrir = (fn) => noTenant(req, fn);
  const r = await umaPorVez(u.tenantId, () => xmlCompleto(abrir, u.tenantId, chave));
  res.status('pendente' in r ? 202 : 200).json(r);
});

/** XML completo já recebido (sem ir à SEFAZ) */
async function xmlGuardado(trx: Trx, chave: string) {
  const n = await trx.selectFrom('notasRecebidas').select(['situacao', 'xml']).where('chave', '=', chave).executeTakeFirst();
  if (!n) throw naoEncontrado('Nota não encontrada');
  if (n.situacao !== 'completa') throw requisicaoInvalida('Só o resumo desta nota foi recebido. Use "Baixar XML" para buscar o XML completo na SEFAZ.');
  return n.xml;
}

// POST /api/notas-recebidas/xml { xml } → guarda o XML de uma nota importada manualmente (Importar XML da compra):
// a nota fica completa, e o DANFE e o XML passam a sair pela chave, como as baixadas da SEFAZ
notasRecebidasRotas.post('/xml', async (req, res) => {
  const { xml } = validar(z.object({ xml: z.string().min(100).max(900_000) }), req.body);
  if (!/<NFe[\s>]/.test(xml) || !/<infNFe[\s>]/.test(xml)) throw requisicaoInvalida('O arquivo não é o XML de uma NF-e');
  const chave = tagXml(xml, 'chNFe') ?? xml.match(/<infNFe[^>]*\sId="NFe(\d{44})"/)?.[1];
  if (!chave || !/^\d{44}$/.test(chave)) throw requisicaoInvalida('Chave de acesso não encontrada no XML');
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const dados = {
    situacao: 'completa' as const,
    cnpjEmitente: tagXml(xml, 'CNPJ') ?? tagXml(xml, 'CPF') ?? '',
    nomeEmitente: tagXml(xml, 'xNome') ?? '',
    numero: tagXml(xml, 'nNF') ?? String(Number(chave.slice(25, 34))),
    valor: Number(tagXml(xml, 'vNF') ?? 0),
    dataEmissao: tagXml(xml, 'dhEmi') ? new Date(tagXml(xml, 'dhEmi')!) : null,
    xml,
    atualizadoEm: new Date(),
  };
  await noTenant(req, (trx) =>
    trx
      .insertInto('notasRecebidas')
      .values({ empresaId: u.tenantId, chave, cienciaEm: null, ...dados })
      .onConflict((oc) => oc.columns(['empresaId', 'chave']).doUpdateSet(dados))
      .execute(),
  );
  res.json({ chave });
});

// GET /api/notas-recebidas/:chave/xml → arquivo XML (só a nota completa)
notasRecebidasRotas.get('/:chave/xml', async (req, res) => {
  const chave = lerChave(req.params.chave);
  const xml = await noTenant(req, (trx) => xmlGuardado(trx, chave));
  res.setHeader('Content-Disposition', `attachment; filename="${chave}.xml"`);
  res.type('application/xml').send(xml);
});

// GET /api/notas-recebidas/:chave/danfe → PDF do DANFE (gerado a partir do XML completo)
notasRecebidasRotas.get('/:chave/danfe', async (req, res) => {
  const chave = lerChave(req.params.chave);
  const xml = await noTenant(req, (trx) => xmlGuardado(trx, chave));
  const pasta = await fs.mkdtemp(path.join(os.tmpdir(), 'danfe-'));
  const arquivo = path.join(pasta, `${chave}.pdf`);
  try {
    const r = await NFE_GerarDanfe({ data: xml, chave, outputPath: arquivo });
    if (!r?.success) throw new ErroApi(422, `Não foi possível gerar o DANFE: ${r?.message ?? 'erro desconhecido'}`, 'danfe');
    const pdf = await pdfPronto(arquivo);
    res.setHeader('Content-Disposition', `inline; filename="DANFE-${chave}.pdf"`);
    res.type('application/pdf').send(pdf);
  } finally {
    await fs.rm(pasta, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** A lib resolve antes de o pdfkit terminar de gravar: espera o tamanho parar de mudar */
async function pdfPronto(arquivo: string, limiteMs = 15_000) {
  const inicio = Date.now();
  let anterior = -1;
  while (Date.now() - inicio < limiteMs) {
    const tamanho = await fs.stat(arquivo).then((s) => s.size).catch(() => -1);
    if (tamanho > 0 && tamanho === anterior) return fs.readFile(arquivo);
    anterior = tamanho;
    await new Promise((ok) => setTimeout(ok, 150));
  }
  throw new ErroApi(500, 'O DANFE não foi gerado a tempo', 'danfe');
}

const NOMES_MANIFESTACAO: Record<TipoManifestacao, string> = {
  '210200': 'Confirmação da operação',
  '210210': 'Ciência da operação',
  '210220': 'Desconhecimento da operação',
  '210240': 'Operação não realizada',
};
const TIPOS = Object.keys(EVENTOS_MANIFESTACAO) as [TipoManifestacao, ...TipoManifestacao[]];

// POST /api/notas-recebidas/:chave/manifestar { tipo, justificativa? } → manifestação registrada na SEFAZ
notasRecebidasRotas.post('/:chave/manifestar', async (req, res) => {
  const chave = lerChave(req.params.chave);
  const d = validar(
    z
      .object({
        tipo: z.enum(TIPOS, { error: 'Escolha a manifestação' }),
        justificativa: z.string().trim().max(255, 'Máximo de 255 caracteres').optional().default(''),
      })
      .refine((v) => v.tipo !== '210240' || v.justificativa.length >= 15, { path: ['justificativa'], message: 'Informe a justificativa (mínimo de 15 caracteres)' }),
    req.body,
  );
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const abrir: Abrir = (fn) => noTenant(req, fn);
  const r = await umaPorVez(u.tenantId, async () => {
    const { ctx, nota } = await abrir(async (trx) => ({
      ctx: await contexto(trx),
      nota: await trx.selectFrom('notasRecebidas').select(['manifestacao', 'cancelada']).where('chave', '=', chave).executeTakeFirst(),
    }));
    if (!nota) throw naoEncontrado('Nota não encontrada');
    if (nota.cancelada) throw requisicaoInvalida('Esta nota foi cancelada pelo fornecedor');
    if (d.tipo === '210210' && nota.manifestacao && nota.manifestacao !== '210210')
      throw requisicaoInvalida('A nota já tem uma manifestação conclusiva: a ciência não pode mais ser registrada');
    const [ret] = await manifestar(ctx.pem, ctx.cnpj, [chave], d.tipo, d.justificativa);
    // 573 = o mesmo evento já tinha sido registrado
    if (!CIENCIA_OK.includes(ret.cStat))
      throw new ErroApi(422, `SEFAZ recusou a ${NOMES_MANIFESTACAO[d.tipo].toLowerCase()}: ${ret.xMotivo} (${ret.cStat})`, 'rejeicao_sefaz');
    const agora = new Date();
    await abrir((trx) =>
      trx
        .updateTable('notasRecebidas')
        .set({
          manifestacao: d.tipo,
          manifestacaoEm: agora,
          manifestacaoJustificativa: d.tipo === '210240' ? d.justificativa : '',
          ...(d.tipo === '210210' || d.tipo === '210200' ? { cienciaEm: agora } : {}),
          atualizadoEm: agora,
        })
        .where('chave', '=', chave)
        .execute(),
    );
    return { chave, manifestacao: d.tipo, manifestacaoEm: agora, mensagem: `${NOMES_MANIFESTACAO[d.tipo]} registrada na SEFAZ` };
  });
  res.json(r);
});
