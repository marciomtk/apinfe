import { createHash, createSign } from 'node:crypto';
import https from 'node:https';
import zlib from 'node:zlib';
import { ErroApi } from '../../../core/erros.js';
import { tagXml } from '../../../util.js';

/*
 * Cliente da SEFAZ (Ambiente Nacional, PRODUÇÃO) com o certificado A1 da empresa — mTLS direto, sem a lib
 * fiscal (que é de um emitente só, do .env):
 *   NFeDistribuicaoDFe — notas emitidas contra o CNPJ (por NSU ou pela chave); não é assinada
 *   NFeRecepcaoEvento4 — Ciência da Operação (210210), assinada (XMLDSig enveloped, RSA-SHA1, C14N)
 */

const URL_DISTRIBUICAO = 'https://www1.nfe.fazenda.gov.br/NFeDistribuicaoDFe/NFeDistribuicaoDFe.asmx';
const URL_EVENTO = 'https://www.nfe.fazenda.gov.br/NFeRecepcaoEvento4/NFeRecepcaoEvento4.asmx';
const NS_NFE = 'http://www.portalfiscal.inf.br/nfe';
const TEMPO_LIMITE = 60_000;

export type Pem = { key: string; cert: string };
export type DocDistribuido = { nsu: string; schema: string; xml: string };
export type RetornoDist = { cStat: string; xMotivo: string; ultNSU: string; maxNSU: string; docs: DocDistribuido[] };

/** Código IBGE da UF (cUFAutor) */
const CUF: Record<string, number> = {
  RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17, MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27,
  SE: 28, BA: 29, MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41, SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53,
};
export const codigoUf = (uf: string) => CUF[uf.toUpperCase()];

const falhaSefaz = (mensagem: string) => new ErroApi(502, mensagem, 'sefaz_indisponivel');

function postarSoap(url: string, action: string, corpo: string, pem: Pem) {
  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">' +
    `<soap12:Body>${corpo}</soap12:Body></soap12:Envelope>`;
  return new Promise<string>((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        key: pem.key,
        cert: pem.cert,
        timeout: TEMPO_LIMITE,
        headers: { 'Content-Type': `application/soap+xml; charset=utf-8; action="${action}"`, 'Content-Length': Buffer.byteLength(envelope) },
      },
      (res) => {
        const partes: Buffer[] = [];
        res.on('data', (p: Buffer) => partes.push(p));
        res.on('end', () => {
          const xml = Buffer.concat(partes).toString('utf8');
          if ((res.statusCode ?? 0) >= 400 && !xml.includes('<cStat>')) {
            const motivo = xml.match(/<soap:Text[^>]*>([^<]*)</)?.[1] ?? xml.match(/<faultstring>([^<]*)</)?.[1];
            reject(falhaSefaz(`A SEFAZ respondeu ${res.statusCode}${motivo ? `: ${motivo}` : ''}`));
          } else resolve(xml);
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
    req.on('error', (e) => reject(e instanceof ErroApi ? e : falhaSefaz(`Não foi possível acessar a SEFAZ (${e.message})`)));
    req.end(envelope);
  });
}

/** Consulta da Distribuição DF-e: por NSU (ultNSU) ou por chave */
export async function distribuir(pem: Pem, cnpj: string, uf: string, consulta: { ultNSU: string } | { chave: string }): Promise<RetornoDist> {
  const filtro = 'chave' in consulta ? `<consChNFe><chNFe>${consulta.chave}</chNFe></consChNFe>` : `<distNSU><ultNSU>${consulta.ultNSU.padStart(15, '0')}</ultNSU></distNSU>`;
  const dados = `<distDFeInt xmlns="${NS_NFE}" versao="1.01"><tpAmb>1</tpAmb><cUFAutor>${codigoUf(uf)}</cUFAutor><CNPJ>${cnpj}</CNPJ>${filtro}</distDFeInt>`;
  const ns = 'http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe';
  const xml = await postarSoap(URL_DISTRIBUICAO, `${ns}/nfeDistDFeInteresse`, `<nfeDistDFeInteresse xmlns="${ns}"><nfeDadosMsg>${dados}</nfeDadosMsg></nfeDistDFeInteresse>`, pem);
  const ret = xml.match(/<retDistDFeInt\b[\s\S]*<\/retDistDFeInt>/)?.[0];
  if (!ret) throw falhaSefaz('A SEFAZ não devolveu o retorno da distribuição');
  return {
    cStat: tagXml(ret, 'cStat') ?? '',
    xMotivo: tagXml(ret, 'xMotivo') ?? '',
    ultNSU: tagXml(ret, 'ultNSU') ?? '',
    maxNSU: tagXml(ret, 'maxNSU') ?? '',
    docs: [...ret.matchAll(/<docZip\b([^>]*)>([^<]+)<\/docZip>/g)].map(([, attrs, b64]) => ({
      nsu: attrs.match(/NSU="(\d+)"/)?.[1] ?? '',
      schema: attrs.match(/schema="([^"]+)"/)?.[1] ?? '',
      xml: zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'),
    })),
  };
}

/** Data e hora de Brasília (sem horário de verão desde 2019), um pouco no passado para não cair "no futuro" na SEFAZ */
function dataHoraBrasilia(d = new Date(Date.now() - 60_000)) {
  return new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 19) + '-03:00';
}

/** Manifestação do destinatário (Ambiente Nacional) */
export const EVENTOS_MANIFESTACAO = {
  '210200': 'Confirmacao da Operacao',
  '210210': 'Ciencia da Operacao',
  '210220': 'Desconhecimento da Operacao',
  '210240': 'Operacao nao Realizada',
} as const;
export type TipoManifestacao = keyof typeof EVENTOS_MANIFESTACAO;

/** Texto em XML (e na forma canônica, que escapa igual): & < > */
const escaparXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Ciência da Operação em até 20 chaves: devolve cStat/xMotivo de cada uma */
export const manifestarCiencia = (pem: Pem, cnpj: string, chaves: string[]) => manifestar(pem, cnpj, chaves, '210210');

/** Evento de manifestação em até 20 chaves (a Operação não Realizada exige justificativa de 15 a 255 caracteres) */
export async function manifestar(pem: Pem, cnpj: string, chaves: string[], tipo: TipoManifestacao, justificativa = '') {
  const certB64 = pem.cert.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)?.[1].replace(/\s/g, '') ?? '';
  const dh = dataHoraBrasilia();
  const xJust = tipo === '210240' ? `<xJust>${escaparXml(justificativa.replace(/\s+/g, ' ').trim())}</xJust>` : '';
  const eventos = chaves.map((chave) => {
    const id = `ID${tipo}${chave}01`;
    const conteudo =
      `<cOrgao>91</cOrgao><tpAmb>1</tpAmb><CNPJ>${cnpj}</CNPJ><chNFe>${chave}</chNFe><dhEvento>${dh}</dhEvento>` +
      `<tpEvento>${tipo}</tpEvento><nSeqEvento>1</nSeqEvento><verEvento>1.00</verEvento>` +
      `<detEvento versao="1.00"><descEvento>${EVENTOS_MANIFESTACAO[tipo]}</descEvento>${xJust}</detEvento>`;
    // Forma canônica (C14N) do infEvento: herda o namespace da NF-e, declarado antes dos atributos
    const canonico = `<infEvento xmlns="${NS_NFE}" Id="${id}">${conteudo}</infEvento>`;
    return `<evento versao="1.00"><infEvento Id="${id}">${conteudo}</infEvento>${assinatura(id, canonico, pem.key, certB64)}</evento>`;
  });
  const dados = `<envEvento xmlns="${NS_NFE}" versao="1.00"><idLote>${String(Date.now()).slice(-15)}</idLote>${eventos.join('')}</envEvento>`;
  const ns = 'http://www.portalfiscal.inf.br/nfe/wsdl/NFeRecepcaoEvento4';
  const xml = await postarSoap(URL_EVENTO, `${ns}/nfeRecepcaoEvento`, `<nfeDadosMsg xmlns="${ns}">${dados}</nfeDadosMsg>`, pem);
  const ret = xml.match(/<retEnvEvento\b[\s\S]*<\/retEnvEvento>/)?.[0];
  if (!ret) throw falhaSefaz('A SEFAZ não devolveu o retorno do evento');
  const porChave = new Map(
    [...ret.matchAll(/<retEvento\b[\s\S]*?<\/retEvento>/g)].map(([r]) => [tagXml(r, 'chNFe'), { cStat: tagXml(r, 'cStat') ?? '', xMotivo: tagXml(r, 'xMotivo') ?? '' }]),
  );
  // Sem retEvento da chave = lote inteiro rejeitado (o motivo é o do lote)
  const lote = { cStat: tagXml(ret, 'cStat') ?? '', xMotivo: tagXml(ret, 'xMotivo') ?? '' };
  return chaves.map((chave) => ({ chave, ...(porChave.get(chave) ?? lote) }));
}

function assinatura(id: string, canonico: string, chave: string, certB64: string) {
  const ds = 'http://www.w3.org/2000/09/xmldsig#';
  const digest = sha1(canonico);
  const signedInfo =
    `<SignedInfo xmlns="${ds}">` +
    '<CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></CanonicalizationMethod>' +
    '<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"></SignatureMethod>' +
    `<Reference URI="#${id}"><Transforms>` +
    '<Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></Transform>' +
    '<Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></Transform>' +
    '</Transforms><DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"></DigestMethod>' +
    `<DigestValue>${digest}</DigestValue></Reference></SignedInfo>`;
  const valor = createSign('RSA-SHA1').update(signedInfo).sign(chave, 'base64');
  return `<Signature xmlns="${ds}">${signedInfo}<SignatureValue>${valor}</SignatureValue><KeyInfo><X509Data><X509Certificate>${certB64}</X509Certificate></X509Data></KeyInfo></Signature>`;
}

const sha1 = (texto: string) => createHash('sha1').update(texto, 'utf8').digest('base64');
