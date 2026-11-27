/*
 * UFs da NFC-e (modelo 65): código IBGE, autorizador, web services 4.00 e as URLs do QR Code e da consulta por chave.
 *
 * Fontes (conferidas em 27/11/2026):
 *  - Web services por autorizador: Portal Nacional da NFC-e (ENCAT) → Desenvolvedor → Webservices Produção /
 *    Homologação (nfce.encat.org/desenvolvedor/webservices-p/ e webservices-h/). UF sem autorizador próprio usa a
 *    SEFAZ Virtual do RS (SVRS).
 *  - QR Code: ENCAT → Desenvolvedor → URL por UF utilizada QR code (nfce.encat.org/desenvolvedor/qrcode/), com o
 *    endereço atual onde a ENCAT lista dois por data (GO, MG, RJ, RN) e a homologação do MA, que lá está com erro de digitação.
 *  - Consulta por chave (urlChave, QR Code 2.00/3.00): a ENCAT publica a tabela como imagem; os endereços abaixo são
 *    os usados pelos emissores de mercado, conferidos com a ENCAT onde ela tem texto (ex.: SP).
 * Se uma UF mudar de endereço, quem usa o pacote pode trocar por `urls` nas opções do cliente / do QR Code.
 */

import type { Ambiente } from '../nfse/dps.js';

export const UFS = [
  'AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA', 'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO',
] as const;
export type Uf = (typeof UFS)[number];

/** Código IBGE da UF (cUF) */
export const CODIGO_UF: Record<Uf, number> = {
  RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17, MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27,
  SE: 28, BA: 29, MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41, SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53,
};

export const ufDoCodigo = (codigo: number) => (Object.keys(CODIGO_UF) as Uf[]).find((u) => CODIGO_UF[u] === codigo);

export type ServicoNfe = 'autorizacao' | 'retAutorizacao' | 'inutilizacao' | 'consultaProtocolo' | 'statusServico' | 'recepcaoEvento';
type Endpoints = Record<ServicoNfe, string>;

/** Autorizadores próprios de NFC-e; as demais UF usam a SVRS */
const AUTORIZADOR_PROPRIO = ['AM', 'GO', 'MG', 'MS', 'MT', 'PR', 'RS', 'SP'] as const;
export type AutorizadorNfce = (typeof AUTORIZADOR_PROPRIO)[number] | 'SVRS';

export const autorizadorNfce = (uf: Uf): AutorizadorNfce => ((AUTORIZADOR_PROPRIO as readonly string[]).includes(uf) ? (uf as AutorizadorNfce) : 'SVRS');

const svrs = (host: string): Endpoints => ({
  autorizacao: `https://${host}/ws/NfeAutorizacao/NFeAutorizacao4.asmx`,
  retAutorizacao: `https://${host}/ws/NfeRetAutorizacao/NFeRetAutorizacao4.asmx`,
  inutilizacao: `https://${host}/ws/nfeinutilizacao/nfeinutilizacao4.asmx`,
  consultaProtocolo: `https://${host}/ws/NfeConsulta/NfeConsulta4.asmx`,
  statusServico: `https://${host}/ws/NfeStatusServico/NfeStatusServico4.asmx`,
  recepcaoEvento: `https://${host}/ws/recepcaoevento/recepcaoevento4.asmx`,
});

/** Web services 4.00 da NFC-e, por autorizador e ambiente (1 = produção, 2 = homologação) */
export const WEBSERVICES_NFCE: Record<AutorizadorNfce, Record<Ambiente, Endpoints>> = {
  SVRS: { 1: svrs('nfce.svrs.rs.gov.br'), 2: svrs('nfce-homologacao.svrs.rs.gov.br') },
  RS: { 1: svrs('nfce.sefazrs.rs.gov.br'), 2: svrs('nfce-homologacao.sefazrs.rs.gov.br') },
  AM: {
    1: {
      autorizacao: 'https://nfce.sefaz.am.gov.br/nfce-services/services/NfeAutorizacao4',
      retAutorizacao: 'https://nfce.sefaz.am.gov.br/nfce-services/services/NfeRetAutorizacao4',
      inutilizacao: 'https://nfce.sefaz.am.gov.br/nfce-services/services/NfeInutilizacao4',
      consultaProtocolo: 'https://nfce.sefaz.am.gov.br/nfce-services/services/NfeConsulta4',
      statusServico: 'https://nfce.sefaz.am.gov.br/nfce-services/services/NfeStatusServico4',
      recepcaoEvento: 'https://nfce.sefaz.am.gov.br/nfce-services/services/RecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/NfeAutorizacao4',
      retAutorizacao: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/NfeRetAutorizacao4',
      inutilizacao: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/NfeInutilizacao4',
      consultaProtocolo: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/NfeConsulta4',
      statusServico: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/NfeStatusServico4',
      recepcaoEvento: 'https://homnfce.sefaz.am.gov.br/nfce-services/services/RecepcaoEvento4',
    },
  },
  GO: {
    1: {
      autorizacao: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeAutorizacao4',
      retAutorizacao: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeRetAutorizacao4',
      inutilizacao: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeInutilizacao4',
      consultaProtocolo: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeConsultaProtocolo4',
      statusServico: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeStatusServico4',
      recepcaoEvento: 'https://nfe.sefaz.go.gov.br/nfe/services/NFeRecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeAutorizacao4',
      retAutorizacao: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeRetAutorizacao4',
      inutilizacao: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeInutilizacao4',
      consultaProtocolo: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeConsultaProtocolo4',
      statusServico: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeStatusServico4',
      recepcaoEvento: 'https://homolog.sefaz.go.gov.br/nfe/services/NFeRecepcaoEvento4',
    },
  },
  MG: {
    1: {
      autorizacao: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeAutorizacao4',
      retAutorizacao: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeRetAutorizacao4',
      inutilizacao: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeInutilizacao4',
      consultaProtocolo: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeConsultaProtocolo4',
      statusServico: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeStatusServico4',
      recepcaoEvento: 'https://nfce.fazenda.mg.gov.br/nfce/services/NFeRecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeAutorizacao4',
      retAutorizacao: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeRetAutorizacao4',
      inutilizacao: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeInutilizacao4',
      consultaProtocolo: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeConsultaProtocolo4',
      statusServico: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeStatusServico4',
      recepcaoEvento: 'https://hnfce.fazenda.mg.gov.br/nfce/services/NFeRecepcaoEvento4',
    },
  },
  MS: {
    1: {
      autorizacao: 'https://nfce.sefaz.ms.gov.br/ws/NFeAutorizacao4',
      retAutorizacao: 'https://nfce.sefaz.ms.gov.br/ws/NFeRetAutorizacao4',
      inutilizacao: 'https://nfce.sefaz.ms.gov.br/ws/NFeInutilizacao4',
      consultaProtocolo: 'https://nfce.sefaz.ms.gov.br/ws/NFeConsultaProtocolo4',
      statusServico: 'https://nfce.sefaz.ms.gov.br/ws/NFeStatusServico4',
      recepcaoEvento: 'https://nfce.sefaz.ms.gov.br/ws/NFeRecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeAutorizacao4',
      retAutorizacao: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeRetAutorizacao4',
      inutilizacao: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeInutilizacao4',
      consultaProtocolo: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeConsultaProtocolo4',
      statusServico: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeStatusServico4',
      recepcaoEvento: 'https://hom.nfce.sefaz.ms.gov.br/ws/NFeRecepcaoEvento4',
    },
  },
  MT: {
    1: {
      autorizacao: 'https://nfce.sefaz.mt.gov.br/nfcews/services/NfeAutorizacao4',
      retAutorizacao: 'https://nfce.sefaz.mt.gov.br/nfcews/services/NfeRetAutorizacao4',
      inutilizacao: 'https://nfce.sefaz.mt.gov.br/nfcews/services/NfeInutilizacao4',
      consultaProtocolo: 'https://nfce.sefaz.mt.gov.br/nfcews/services/NfeConsulta4',
      statusServico: 'https://nfce.sefaz.mt.gov.br/nfcews/services/NfeStatusServico4',
      recepcaoEvento: 'https://nfce.sefaz.mt.gov.br/nfcews/services/RecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/NfeAutorizacao4',
      retAutorizacao: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/NfeRetAutorizacao4',
      inutilizacao: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/NfeInutilizacao4',
      consultaProtocolo: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/NfeConsulta4',
      statusServico: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/NfeStatusServico4',
      recepcaoEvento: 'https://homologacao.sefaz.mt.gov.br/nfcews/services/RecepcaoEvento4',
    },
  },
  PR: {
    1: {
      autorizacao: 'https://nfce.sefa.pr.gov.br/nfce/NFeAutorizacao4',
      retAutorizacao: 'https://nfce.sefa.pr.gov.br/nfce/NFeRetAutorizacao4',
      inutilizacao: 'https://nfce.sefa.pr.gov.br/nfce/NFeInutilizacao4',
      consultaProtocolo: 'https://nfce.sefa.pr.gov.br/nfce/NFeConsultaProtocolo4',
      statusServico: 'https://nfce.sefa.pr.gov.br/nfce/NFeStatusServico4',
      recepcaoEvento: 'https://nfce.sefa.pr.gov.br/nfce/NFeRecepcaoEvento4',
    },
    2: {
      autorizacao: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeAutorizacao4',
      retAutorizacao: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeRetAutorizacao4',
      inutilizacao: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeInutilizacao4',
      consultaProtocolo: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeConsultaProtocolo4',
      statusServico: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeStatusServico4',
      recepcaoEvento: 'https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeRecepcaoEvento4',
    },
  },
  SP: {
    1: {
      autorizacao: 'https://nfce.fazenda.sp.gov.br/ws/NFeAutorizacao4.asmx',
      retAutorizacao: 'https://nfce.fazenda.sp.gov.br/ws/NFeRetAutorizacao4.asmx',
      inutilizacao: 'https://nfce.fazenda.sp.gov.br/ws/NFeInutilizacao4.asmx',
      consultaProtocolo: 'https://nfce.fazenda.sp.gov.br/ws/NFeConsultaProtocolo4.asmx',
      statusServico: 'https://nfce.fazenda.sp.gov.br/ws/NFeStatusServico4.asmx',
      recepcaoEvento: 'https://nfce.fazenda.sp.gov.br/ws/NFeRecepcaoEvento4.asmx',
    },
    2: {
      autorizacao: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeAutorizacao4.asmx',
      retAutorizacao: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeRetAutorizacao4.asmx',
      inutilizacao: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeInutilizacao4.asmx',
      consultaProtocolo: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeConsultaProtocolo4.asmx',
      statusServico: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeStatusServico4.asmx',
      recepcaoEvento: 'https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeRecepcaoEvento4.asmx',
    },
  },
};

/** URL do QR Code (consulta da NFC-e via QR Code) por UF: [produção, homologação] — ENCAT */
export const URL_QRCODE_NFCE: Record<Uf, [string, string]> = {
  AC: ['http://www.sefaznet.ac.gov.br/nfce/qrcode', 'http://www.hml.sefaznet.ac.gov.br/nfce/qrcode'],
  AL: ['http://nfce.sefaz.al.gov.br/QRCode/consultarNFCe.jsp', 'http://nfce.sefaz.al.gov.br/QRCode/consultarNFCe.jsp'],
  AM: ['http://sistemas.sefaz.am.gov.br/nfceweb/consultarNFCe.jsp', 'http://homnfce.sefaz.am.gov.br/nfceweb/consultarNFCe.jsp'],
  AP: ['https://www.sefaz.ap.gov.br/nfce/nfcep.php', 'https://www.sefaz.ap.gov.br/nfcehml/nfce.php'],
  BA: ['http://nfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx', 'http://hnfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx'],
  CE: ['http://nfce.sefaz.ce.gov.br/pages/ShowNFCe.html', 'http://nfceh.sefaz.ce.gov.br/pages/ShowNFCe.html'],
  DF: ['http://www.fazenda.df.gov.br/nfce/qrcode', 'http://www.fazenda.df.gov.br/nfce/qrcode'],
  ES: ['http://app.sefaz.es.gov.br/ConsultaNFCe/', 'http://homologacao.sefaz.es.gov.br/ConsultaNFCe/'],
  GO: ['https://nfeweb.sefaz.go.gov.br/nfeweb/sites/nfce/danfeNFCe', 'https://nfewebhomolog.sefaz.go.gov.br/nfeweb/sites/nfce/danfeNFCe'],
  MA: ['http://nfce.sefaz.ma.gov.br/portal/consultarNFCe.jsp', 'http://www.hom.nfce.sefaz.ma.gov.br/portal/consultarNFCe.jsp'],
  MG: ['https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml', 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml'],
  MS: ['http://www.dfe.ms.gov.br/nfce/qrcode', 'http://www.dfe.ms.gov.br/nfce/qrcode'],
  MT: ['http://www.sefaz.mt.gov.br/nfce/consultanfce', 'http://homologacao.sefaz.mt.gov.br/nfce/consultanfce'],
  PA: ['https://appnfc.sefa.pa.gov.br/portal/view/consultas/nfce/nfceForm.seam', 'https://appnfc.sefa.pa.gov.br/portal-homologacao/view/consultas/nfce/nfceForm.seam'],
  PB: ['http://www.sefaz.pb.gov.br/nfce', 'http://www.sefaz.pb.gov.br/nfcehom'],
  PE: ['http://nfce.sefaz.pe.gov.br/nfce/consulta', 'http://nfcehomolog.sefaz.pe.gov.br/nfce/consulta'],
  PI: ['http://www.sefaz.pi.gov.br/nfce/qrcode', 'http://www.sefaz.pi.gov.br/nfce/qrcode'],
  PR: ['http://www.fazenda.pr.gov.br/nfce/qrcode', 'http://www.fazenda.pr.gov.br/nfce/qrcode'],
  RJ: ['https://consultadfe.fazenda.rj.gov.br/consultaNFCe/QRCode', 'https://consultadfe.fazenda.rj.gov.br/consultaNFCe/QRCode'],
  RN: ['https://nfce.sefaz.rn.gov.br/consultarNFCe.aspx', 'https://hom.nfce.sefaz.rn.gov.br/consultarNFCe.aspx'],
  RO: ['http://www.nfce.sefin.ro.gov.br/consultanfce/consulta.jsp', 'http://www.nfce.sefin.ro.gov.br/consultanfce/consulta.jsp'],
  RR: ['https://www.sefaz.rr.gov.br/nfce/servlet/qrcode', 'http://200.174.88.103:8080/nfce/servlet/qrcode'],
  RS: ['https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx', 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx'],
  SC: ['https://sat.sef.sc.gov.br/nfce/consulta', 'https://hom.sat.sef.sc.gov.br/nfce/consulta'],
  SE: ['http://www.nfce.se.gov.br/nfce/qrcode', 'http://www.hom.nfe.se.gov.br/nfce/qrcode'],
  SP: ['https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx', 'https://www.homologacao.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx'],
  TO: ['http://www.sefaz.to.gov.br/nfce/qrcode', 'http://homologacao.sefaz.to.gov.br/nfce/qrcode'],
};

/** URL da consulta por chave de acesso impressa no DANFE (urlChave) por UF: [produção, homologação] */
export const URL_CHAVE_NFCE: Record<Uf, [string, string]> = {
  AC: ['www.sefaznet.ac.gov.br/nfce/consulta', 'www.sefaznet.ac.gov.br/nfce/consulta'],
  AL: ['www.sefaz.al.gov.br/nfce/consulta', 'www.sefaz.al.gov.br/nfce/consulta'],
  AM: ['www.sefaz.am.gov.br/nfce/consulta', 'www.sefaz.am.gov.br/nfce/consulta'],
  AP: ['www.sefaz.ap.gov.br/nfce/consulta', 'www.sefaz.ap.gov.br/nfce/consulta'],
  BA: ['http://www.sefaz.ba.gov.br/nfce/consulta', 'http://hinternet.sefaz.ba.gov.br/nfce/consulta'],
  CE: ['www.sefaz.ce.gov.br/nfce/consulta', 'www.sefaz.ce.gov.br/nfce/consulta'],
  DF: ['www.fazenda.df.gov.br/nfce/consulta', 'www.fazenda.df.gov.br/nfce/consulta'],
  ES: ['www.sefaz.es.gov.br/nfce/consulta', 'www.sefaz.es.gov.br/nfce/consulta'],
  GO: ['http://www.sefaz.go.gov.br/nfce/consulta', 'http://www.sefaz.go.gov.br/nfce/consulta'],
  MA: ['www.sefaz.ma.gov.br/nfce/consulta', 'www.sefaz.ma.gov.br/nfce/consulta'],
  MG: ['https://portalsped.fazenda.mg.gov.br/portalnfce', 'https://hportalsped.fazenda.mg.gov.br/portalnfce'],
  MS: ['http://www.dfe.ms.gov.br/nfce/consulta', 'http://www.dfe.ms.gov.br/nfce/consulta'],
  MT: ['http://www.sefaz.mt.gov.br/nfce/consultanfce', 'http://homologacao.sefaz.mt.gov.br/nfce/consultanfce'],
  PA: ['www.sefa.pa.gov.br/nfce/consulta', 'www.sefa.pa.gov.br/nfce/consulta'],
  PB: ['www.sefaz.pb.gov.br/nfce/consulta', 'www.sefaz.pb.gov.br/nfcehom'],
  PE: ['nfce.sefaz.pe.gov.br/nfce/consulta', 'nfce.sefaz.pe.gov.br/nfce/consulta'],
  PI: ['www.sefaz.pi.gov.br/nfce/consulta', 'www.sefaz.pi.gov.br/nfce/consulta'],
  PR: ['http://www.fazenda.pr.gov.br/nfce/consulta', 'http://www.fazenda.pr.gov.br/nfce/consulta'],
  RJ: ['www.fazenda.rj.gov.br/nfce/consulta', 'www.fazenda.rj.gov.br/nfce/consulta'],
  RN: ['www.set.rn.gov.br/nfce/consulta', 'www.set.rn.gov.br/nfce/consulta'],
  RO: ['www.sefin.ro.gov.br/nfce/consulta', 'www.sefin.ro.gov.br/nfce/consulta'],
  RR: ['www.sefaz.rr.gov.br/nfce/consulta', 'www.sefaz.rr.gov.br/nfce/consulta'],
  RS: ['www.sefaz.rs.gov.br/nfce/consulta', 'www.sefaz.rs.gov.br/nfce/consulta'],
  SC: ['https://sat.sef.sc.gov.br/nfce/consulta', 'https://hom.sat.sef.sc.gov.br/nfce/consulta'],
  SE: ['http://www.nfce.se.gov.br/nfce/consulta', 'http://www.hom.nfe.se.gov.br/nfce/consulta'],
  SP: ['https://www.nfce.fazenda.sp.gov.br/consulta', 'https://www.homologacao.nfce.fazenda.sp.gov.br/consulta'],
  TO: ['www.sefaz.to.gov.br/nfce/consulta', 'http://homologacao.sefaz.to.gov.br/nfce/consulta.jsf'],
};

export const urlQrCodeNfce = (uf: Uf, ambiente: Ambiente) => URL_QRCODE_NFCE[uf][ambiente - 1];
export const urlChaveNfce = (uf: Uf, ambiente: Ambiente) => URL_CHAVE_NFCE[uf][ambiente - 1];
