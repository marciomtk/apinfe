import { CertificadoRecusado, FalhaComunicacao } from '../erros.js';
import type { Ambiente } from '../nfse/dps.js';
import type { Pem, Plataforma } from '../plataforma.js';
import { assinaturaXml } from '../xml/xmldsig.js';
import { el, soDigitos, texto } from './formato.js';
import { NS_NFE } from './nfce.js';
import { autorizadorNfce, CODIGO_UF, WEBSERVICES_NFCE, type ServicoNfe, type Uf } from './uf.js';

/*
 * Cliente SOAP 1.2 dos web services 4.00 da NFC-e (autorizador da UF ou SVRS), com o A1 da empresa (mTLS):
 *   NFeStatusServico4 ...... status do serviço (107 = em operação)
 *   NFeAutorizacao4 ........ lote de 1 NFC-e, resposta síncrona (obrigatória para lote de 1; NT 2025.001)
 *   NFeConsultaProtocolo4 .. situação da NFC-e pela chave (devolve o protocolo, inclusive o de nota já autorizada)
 *   NFeRecepcaoEvento4 ..... cancelamento (110111)
 *   NFeInutilizacao4 ....... inutilização de numeração
 * Falha de rede ou erro HTTP sem cStat = FalhaComunicacao (não se sabe se a SEFAZ recebeu: conferir pela consulta).
 */

const WSDL = 'http://www.portalfiscal.inf.br/nfe/wsdl';
const OPERACAO: Record<Exclude<ServicoNfe, 'retAutorizacao'>, [string, string]> = {
  statusServico: ['NFeStatusServico4', 'nfeStatusServicoNF'],
  autorizacao: ['NFeAutorizacao4', 'nfeAutorizacaoLote'],
  consultaProtocolo: ['NFeConsultaProtocolo4', 'nfeConsultaNF'],
  recepcaoEvento: ['NFeRecepcaoEvento4', 'nfeRecepcaoEvento'],
  inutilizacao: ['NFeInutilizacao4', 'nfeInutilizacaoNF'],
};

export interface RetornoSefaz {
  cStat: string;
  xMotivo: string;
}

export interface ProtocoloNfe extends RetornoSefaz {
  chave: string;
  nProt: string;
  dhRecbto: string;
  /** protNFe como veio (vai para o nfeProc) */
  xml: string;
}

/** Autorizado o uso (100) ou autorizado fora de prazo (150) */
export const autorizada = (cStat: string) => cStat === '100' || cStat === '150';
/** Denegado o uso: a numeração fica usada, a nota não vale (110, 301, 302, 303) */
export const denegada = (cStat: string) => ['110', '301', '302', '303'].includes(cStat);

/** Primeiro valor da tag (com ou sem prefixo de namespace) */
export function tag(xml: string, nome: string) {
  return xml.match(new RegExp(`<(?:[\\w-]+:)?${nome}(?:\\s[^>]*)?>([^<]*)</(?:[\\w-]+:)?${nome}>`))?.[1];
}
/** Primeiro elemento inteiro (com as tags) */
export function bloco(xml: string, nome: string) {
  return xml.match(new RegExp(`<(?:[\\w-]+:)?${nome}\\b[\\s\\S]*?</(?:[\\w-]+:)?${nome}>`))?.[0];
}
const retorno = (xml: string): RetornoSefaz => ({ cStat: tag(xml, 'cStat') ?? '', xMotivo: tag(xml, 'xMotivo') ?? '' });

function lerProtocolo(xml: string): ProtocoloNfe | undefined {
  const prot = bloco(xml, 'protNFe');
  if (!prot) return undefined;
  return { ...retorno(prot), chave: tag(prot, 'chNFe') ?? '', nProt: tag(prot, 'nProt') ?? '', dhRecbto: tag(prot, 'dhRecbto') ?? '', xml: prot };
}

const semDeclaracao = (xml: string) => xml.replace(/^\s*<\?xml[^>]*\?>/, '');

/** NFC-e autorizada para guardar e distribuir: NFe + protNFe */
export const montarNfeProc = (xmlNfe: string, protNFe: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="${NS_NFE}" versao="4.00">${semDeclaracao(xmlNfe)}${protNFe}</nfeProc>`;

/** Data e hora de Brasília (UTC−3), um minuto no passado (evento "no futuro" é rejeitado) */
export function agoraBrasiliaNfe(d = new Date(Date.now() - 60_000)) {
  return new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 19) + '-03:00';
}

export interface OpcoesSefazNfce {
  plataforma: Plataforma;
  /** UF do emitente (define o autorizador e o cUF/cOrgao) */
  uf: Uf;
  /** Troca endereços (servidor simulado dos testes, UF que mudou de endereço) */
  urls?: Partial<Record<Ambiente, Partial<Record<ServicoNfe, string>>>>;
}

export function clienteSefazNfce({ plataforma, uf, urls }: OpcoesSefazNfce) {
  const { transporte, cripto } = plataforma;
  const cUF = CODIGO_UF[uf];

  async function soap(ambiente: Ambiente, servico: keyof typeof OPERACAO, pem: Pem, dados: string) {
    const [ws, op] = OPERACAO[servico];
    const url = urls?.[ambiente]?.[servico] ?? WEBSERVICES_NFCE[autorizadorNfce(uf)][ambiente][servico];
    const envelope =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">' +
      `<soap12:Body><nfeDadosMsg xmlns="${WSDL}/${ws}">${dados}</nfeDadosMsg></soap12:Body></soap12:Envelope>`;
    let r;
    try {
      r = await transporte({
        url,
        metodo: 'POST',
        certificado: pem,
        corpo: envelope,
        cabecalhos: { 'Content-Type': `application/soap+xml; charset=utf-8; action="${WSDL}/${ws}/${op}"` },
      });
    } catch (e) {
      if (e instanceof FalhaComunicacao) throw new FalhaComunicacao(`Não foi possível acessar a SEFAZ (${e.message})`);
      throw e;
    }
    if (!/<(?:[\w-]+:)?cStat>/.test(r.corpo)) {
      if (r.status === 401 || r.status === 403) throw new CertificadoRecusado('A SEFAZ recusou o certificado digital da empresa (confira se é o e-CNPJ A1 da empresa e se está válido)');
      const motivo = tag(r.corpo, 'Text') ?? tag(r.corpo, 'faultstring') ?? tag(r.corpo, 'Reason');
      throw new FalhaComunicacao(`A SEFAZ respondeu ${r.status}${motivo ? `: ${motivo}` : ' sem o retorno do serviço'}`);
    }
    return r.corpo;
  }

  return {
    /** Status do serviço de autorização (107 = em operação) */
    async statusServico(ambiente: Ambiente, pem: Pem) {
      const xml = await soap(ambiente, 'statusServico', pem, `<consStatServ xmlns="${NS_NFE}" versao="4.00"><tpAmb>${ambiente}</tpAmb><cUF>${cUF}</cUF><xServ>STATUS</xServ></consStatServ>`);
      const ret = bloco(xml, 'retConsStatServ') ?? xml;
      return { ...retorno(ret), emOperacao: tag(ret, 'cStat') === '107', tMed: tag(ret, 'tMed'), dhRetorno: tag(ret, 'dhRetorno') };
    },

    /**
     * Envia a NFC-e assinada (lote de 1, síncrono). Autorizada: devolve o protocolo e o nfeProc. Rejeitada: o motivo
     * no protocolo (ou no lote, quando o lote inteiro é recusado). Duplicidade (204/539): conferir pela consulta.
     */
    async autorizar(ambiente: Ambiente, pem: Pem, xmlNfe: string, idLote = String(Date.now()).slice(-15)) {
      const dados = `<enviNFe xmlns="${NS_NFE}" versao="4.00"><idLote>${idLote}</idLote><indSinc>1</indSinc>${semDeclaracao(xmlNfe)}</enviNFe>`;
      const xml = await soap(ambiente, 'autorizacao', pem, dados);
      const ret = bloco(xml, 'retEnviNFe') ?? xml;
      const protocolo = lerProtocolo(ret);
      const lote = retorno(protocolo ? ret.replace(protocolo.xml, '') : ret);
      return {
        lote,
        protocolo,
        /** Recibo, se a SEFAZ processou em segundo plano (103): consultar pela chave */
        recibo: tag(ret, 'nRec'),
        nfeProc: protocolo && (autorizada(protocolo.cStat) || denegada(protocolo.cStat)) ? montarNfeProc(xmlNfe, protocolo.xml) : undefined,
      };
    },

    /** Situação da NFC-e pela chave: 100/150 autorizada, 101/135/155 cancelada, 217 não consta */
    async consultar(ambiente: Ambiente, pem: Pem, chave: string) {
      const xml = await soap(ambiente, 'consultaProtocolo', pem, `<consSitNFe xmlns="${NS_NFE}" versao="4.00"><tpAmb>${ambiente}</tpAmb><xServ>CONSULTAR</xServ><chNFe>${chave}</chNFe></consSitNFe>`);
      const ret = bloco(xml, 'retConsSitNFe') ?? xml;
      const protocolo = lerProtocolo(ret);
      const semFilhos = ret.replace(/<(?:[\w-]+:)?(protNFe|procEventoNFe)\b[\s\S]*?<\/(?:[\w-]+:)?\1>/g, '');
      const eventos = [...ret.matchAll(/<(?:[\w-]+:)?procEventoNFe\b[\s\S]*?<\/(?:[\w-]+:)?procEventoNFe>/g)].map((m) => m[0]);
      return { ...retorno(semFilhos), protocolo, eventos };
    },

    /** Cancelamento (110111): até 30 min após a autorização na maioria das UF (fora disso, 501) */
    async cancelar(ambiente: Ambiente, pem: Pem, c: { chave: string; cnpj: string; protocolo: string; justificativa: string; dhEvento?: string }) {
      const id = `ID110111${c.chave}01`;
      const conteudo =
        `<cOrgao>${cUF}</cOrgao><tpAmb>${ambiente}</tpAmb>${el('CNPJ', soDigitos(c.cnpj))}<chNFe>${c.chave}</chNFe><dhEvento>${c.dhEvento ?? agoraBrasiliaNfe()}</dhEvento>` +
        `<tpEvento>110111</tpEvento><nSeqEvento>1</nSeqEvento><verEvento>1.00</verEvento>` +
        `<detEvento versao="1.00"><descEvento>Cancelamento</descEvento><nProt>${c.protocolo}</nProt>${el('xJust', texto(c.justificativa, 255))}</detEvento>`;
      const canonico = `<infEvento xmlns="${NS_NFE}" Id="${id}">${conteudo}</infEvento>`;
      const evento = `<evento versao="1.00"><infEvento Id="${id}">${conteudo}</infEvento>${assinaturaXml(cripto, id, canonico, pem.key, pem.cert)}</evento>`;
      const xml = await soap(ambiente, 'recepcaoEvento', pem, `<envEvento xmlns="${NS_NFE}" versao="1.00"><idLote>${String(Date.now()).slice(-15)}</idLote>${evento}</envEvento>`);
      const ret = bloco(xml, 'retEnvEvento') ?? xml;
      const retEvento = bloco(ret, 'retEvento');
      const r = retEvento ? retorno(retEvento) : retorno(ret);
      const registrado = !!retEvento && ['135', '136', '155'].includes(r.cStat);
      return {
        ...r,
        registrado,
        protocolo: retEvento ? tag(retEvento, 'nProt') : undefined,
        xml: registrado ? `<?xml version="1.0" encoding="UTF-8"?><procEventoNFe xmlns="${NS_NFE}" versao="1.00">${evento}${retEvento}</procEventoNFe>` : undefined,
      };
    },

    /** Inutilização de uma faixa de numeração da série (102 = homologada) */
    async inutilizar(ambiente: Ambiente, pem: Pem, i: { cnpj: string; serie: number; inicio: number; fim: number; justificativa: string; ano?: number }) {
      const ano = String(i.ano ?? new Date().getFullYear()).slice(-2);
      const cnpj = soDigitos(i.cnpj);
      const id = `ID${cUF}${ano}${cnpj}65${String(i.serie).padStart(3, '0')}${String(i.inicio).padStart(9, '0')}${String(i.fim).padStart(9, '0')}`;
      const conteudo =
        `<tpAmb>${ambiente}</tpAmb><xServ>INUTILIZAR</xServ><cUF>${cUF}</cUF><ano>${ano}</ano><CNPJ>${cnpj}</CNPJ><mod>65</mod>` +
        `<serie>${i.serie}</serie><nNFIni>${i.inicio}</nNFIni><nNFFin>${i.fim}</nNFFin>${el('xJust', texto(i.justificativa, 255))}`;
      const canonico = `<infInut xmlns="${NS_NFE}" Id="${id}">${conteudo}</infInut>`;
      const pedido = `<inutNFe xmlns="${NS_NFE}" versao="4.00"><infInut Id="${id}">${conteudo}</infInut>${assinaturaXml(cripto, id, canonico, pem.key, pem.cert)}</inutNFe>`;
      const xml = await soap(ambiente, 'inutilizacao', pem, pedido);
      const ret = bloco(xml, 'retInutNFe') ?? xml;
      const r = retorno(ret);
      return {
        ...r,
        homologada: r.cStat === '102',
        protocolo: tag(ret, 'nProt'),
        xml: r.cStat === '102' ? `<?xml version="1.0" encoding="UTF-8"?><procInutNFe xmlns="${NS_NFE}" versao="4.00">${pedido.replace(` xmlns="${NS_NFE}"`, '')}${ret}</procInutNFe>` : undefined,
      };
    },
  };
}

export type ClienteSefazNfce = ReturnType<typeof clienteSefazNfce>;
