import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { pemDoCertificadoA1 } from '../../../core/certificado.js';
import { decifrar } from '../../../core/cifra.js';
import { ErroApi, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zPaginacao } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { tagXml } from '../../../util.js';
import { distribuir, manifestarCiencia, codigoUf, type DocDistribuido, type Pem } from './sefaz.js';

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

const aguarde = (mensagem: string) => new ErroApi(429, mensagem, 'aguarde');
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

/** Ciência nas chaves (em lotes de 20); marca as aceitas */
async function ciencia(abrir: Abrir, ctx: Contexto, chaves: string[]) {
  const resultados: { chave: string; cStat: string; xMotivo: string }[] = [];
  for (let i = 0; i < chaves.length; i += CIENCIA_POR_LOTE) {
    const lote = await manifestarCiencia(ctx.pem, ctx.cnpj, chaves.slice(i, i + CIENCIA_POR_LOTE));
    resultados.push(...lote);
    const ok = lote.filter((r) => CIENCIA_OK.includes(r.cStat)).map((r) => r.chave);
    if (ok.length) await abrir((trx) => trx.updateTable('notasRecebidas').set({ cienciaEm: new Date() }).where('chave', 'in', ok).execute());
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
        .set({ ultNsu, maxNsu, proximaConsulta: proxima, ultimaConsulta: new Date(), ultimoRetorno: retorno })
        .execute();
    });
    if (esgotou) break;
  }

  const pendentes = await abrir((trx) =>
    trx.selectFrom('notasRecebidas').select('chave').where('situacao', '=', 'resumo').where('cancelada', '=', false).where('cienciaEm', 'is', null).execute(),
  );
  const ciencias = comCiencia && pendentes.length ? await ciencia(abrir, ctx, pendentes.map((p) => p.chave)) : [];
  return { documentos, ciencias: ciencias.length, proximaConsulta: proxima };
}

/** XML completo da nota: se só houver o resumo, manifesta a ciência e consulta pela chave */
export async function xmlCompleto(abrir: Abrir, empresaId: string, chave: string) {
  const ler = () => abrir((trx) => trx.selectFrom('notasRecebidas').select(['situacao', 'xml', 'cancelada', 'cienciaEm']).where('chave', '=', chave).executeTakeFirst());
  let nota = await ler();
  if (nota?.situacao === 'completa') return { xml: nota.xml };
  if (nota?.cancelada) throw requisicaoInvalida('Esta nota foi cancelada pelo fornecedor');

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
  if (!nota?.cienciaEm) {
    const [r] = await ciencia(abrir, ctx, [chave]);
    if (!CIENCIA_OK.includes(r.cStat)) throw new ErroApi(422, `SEFAZ recusou a ciência da operação: ${r.xMotivo} (${r.cStat})`, 'rejeicao_sefaz');
    await new Promise((ok) => setTimeout(ok, 5000));
  }
  nota = await consultar();
  if (nota?.situacao === 'completa') return { xml: nota.xml };
  return { pendente: true as const };
}

const zChave = z.string().regex(/^\d{44}$/, 'Chave de acesso inválida');

// GET /api/notas-recebidas?pagina&limite&busca → { certificado, estado, itens, total }
notasRecebidasRotas.get('/', async (req, res) => {
  const f = validar(zPaginacao.extend({ busca: z.string().trim().max(100).optional() }), req.query);
  res.json(
    await noTenant(req, async (trx) => {
      const cert = await trx.selectFrom('certificadosDigitais').select(['validoAte']).executeTakeFirst();
      const estado = await trx.selectFrom('nfeDistribuicao').select(['proximaConsulta', 'bloqueadoAte', 'ultimaConsulta', 'ultimoRetorno']).executeTakeFirst();
      let q = trx.selectFrom('notasRecebidas');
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
      const [itens, total] = await Promise.all([
        q
          .select(['chave', 'situacao', 'cnpjEmitente', 'nomeEmitente', 'numero', 'valor', 'dataEmissao', 'cancelada', 'cienciaEm', 'recebidaEm'])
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
      };
    }),
  );
});

// POST /api/notas-recebidas/sincronizar → { documentos, ciencias, proximaConsulta }
notasRecebidasRotas.post('/sincronizar', async (req, res) => {
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const abrir: Abrir = (fn) => noTenant(req, fn);
  res.json(await umaPorVez(u.tenantId, () => sincronizar(abrir, u.tenantId)));
});

// POST /api/notas-recebidas/:chave/xml → 200 { xml } | 202 { pendente: true } (a SEFAZ ainda não liberou)
notasRecebidasRotas.post('/:chave/xml', async (req, res) => {
  const chave = validar(zChave, req.params.chave);
  const u = req.usuario!;
  if (u.escopo !== 'tenant') throw requisicaoInvalida('Somente no ERP');
  const abrir: Abrir = (fn) => noTenant(req, fn);
  const r = await umaPorVez(u.tenantId, () => xmlCompleto(abrir, u.tenantId, chave));
  res.status('pendente' in r ? 202 : 200).json(r);
});
