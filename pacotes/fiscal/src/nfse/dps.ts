import type { Cripto, Pem } from '../plataforma.js';
import { assinaturaXml, escaparXml } from '../xml/xmldsig.js';

/*
 * DPS (Declaração de Prestação de Serviço) e Pedido de Registro de Evento do Sistema Nacional NFS-e.
 * Leiautes conferidos nos esquemas oficiais (gov.br/nfse → Documentação técnica):
 *   - produção ............ esquemas-xsd-v1.01-20260209 (DPS_v1.01.xsd)
 *   - produção restrita ... esquemas-xsd-producao-restrita-20261124 (homologação; já com os campos da
 *     reforma tributária: finNFSe e indDest obrigatórios, xDescServ depois do cNBS)
 * Regras do Anexo I aplicadas aqui: com o prestador como emitente (tpEmit = 1) não vão o nome nem o
 * endereço dele (o sistema nacional usa o cadastro); MEI não informa alíquota; o total aproximado de tributos
 * depende do Simples Nacional (MEI: indTotTrib = 0; ME/EPP: pTotTribSN; não optante: pTotTrib).
 * O XML sai sem prefixo de namespace, em UTF-8 e já na forma canônica (ver core/xmldsig.ts).
 */

export const NS_NFSE = 'http://www.sped.fazenda.gov.br/nfse';
export const VERSAO_DPS = '1.01';
export const VERSAO_APLICATIVO = 'RinocodeERP-1.0';

export type Ambiente = 1 | 2;

export interface EnderecoDps {
  cMun: string;
  cep: string;
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
}

export interface EntradaDps {
  ambiente: Ambiente;
  /** AAAA-MM-DDThh:mm:ss-03:00 */
  dhEmi: string;
  serie: string;
  numero: number;
  /** AAAA-MM-DD */
  competencia: string;
  /** Código IBGE do município emissor (o da empresa) */
  municipioEmissor: string;
  prestador: {
    cnpj?: string;
    cpf?: string;
    inscricaoMunicipal?: string;
    fone?: string;
    email?: string;
    /** 1 = não optante; 2 = MEI; 3 = ME/EPP */
    opSimpNac: 1 | 2 | 3;
    regApTribSN?: 1 | 2 | 3;
    regEspTrib: number;
  };
  /** Sem tomador = tomador não identificado */
  tomador?: {
    cnpj?: string;
    cpf?: string;
    nome: string;
    inscricaoMunicipal?: string;
    endereco?: EnderecoDps;
    fone?: string;
    email?: string;
  };
  servico: {
    /** Código IBGE do município da prestação */
    localPrestacao: string;
    cTribNac: string;
    cTribMun?: string;
    cNBS?: string;
    descricao: string;
    pedido?: string;
    infComplementares?: string;
  };
  valores: { servico: number; descontoIncondicionado?: number; descontoCondicionado?: number };
  iss: {
    /** 1 = tributável; 2 = imunidade; 4 = não incidência */
    tribISSQN: 1 | 2 | 4;
    tpImunidade?: number;
    /** 1 = não retido; 2 = retido pelo tomador */
    tpRetISSQN: 1 | 2;
    aliquota?: number | null;
  };
  /** Valor aproximado dos tributos (Lei 12.741): percentuais */
  tributosAproximados?: { simples?: number | null; federal?: number | null; estadual?: number | null; municipal?: number | null };
}

const soDigitos = (v: string | undefined) => (v ?? '').replace(/\D/g, '');
const dec = (v: number) => (Math.round(v * 100) / 100).toFixed(2);
/** Elemento com texto (vazio não sai: tag vazia não é canônica e o esquema recusa) */
const el = (tag: string, valor: string | number | undefined | null) => {
  const t = valor === undefined || valor === null ? '' : String(valor).trim();
  return t ? `<${tag}>${escaparXml(t)}</${tag}>` : '';
};
/** Texto livre: sem quebras/espaços repetidos nas pontas, até o limite do campo */
const texto = (v: string | undefined, max: number) => (v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

/** "DPS" + município (7) + tipo de inscrição (1 = CPF, 2 = CNPJ) + inscrição (14) + série (5) + número (15) */
export function idDps(e: Pick<EntradaDps, 'municipioEmissor' | 'serie' | 'numero' | 'prestador'>) {
  const cnpj = soDigitos(e.prestador.cnpj);
  const tipo = cnpj ? '2' : '1';
  const inscricao = (cnpj || soDigitos(e.prestador.cpf)).padStart(14, '0');
  return `DPS${e.municipioEmissor}${tipo}${inscricao}${e.serie.padStart(5, '0')}${String(e.numero).padStart(15, '0')}`;
}

function endereco(end: EnderecoDps | undefined) {
  if (!end) return '';
  return (
    `<end><endNac>${el('cMun', end.cMun)}${el('CEP', end.cep)}</endNac>` +
    `${el('xLgr', texto(end.logradouro, 255))}${el('nro', texto(end.numero, 60) || 'S/N')}${el('xCpl', texto(end.complemento, 156))}${el('xBairro', texto(end.bairro, 60))}</end>`
  );
}

function documento(p: { cnpj?: string; cpf?: string }) {
  const cnpj = soDigitos(p.cnpj);
  return cnpj ? el('CNPJ', cnpj) : el('CPF', soDigitos(p.cpf));
}

function totalTributos(e: EntradaDps) {
  const t = e.tributosAproximados ?? {};
  if (e.prestador.opSimpNac === 2) return '<totTrib><indTotTrib>0</indTotTrib></totTrib>';
  if (e.prestador.opSimpNac === 3) return `<totTrib><pTotTribSN>${dec(t.simples ?? 0)}</pTotTribSN></totTrib>`;
  return `<totTrib><pTotTrib><pTotTribFed>${dec(t.federal ?? 0)}</pTotTribFed><pTotTribEst>${dec(t.estadual ?? 0)}</pTotTribEst><pTotTribMun>${dec(t.municipal ?? 0)}</pTotTribMun></pTotTrib></totTrib>`;
}

/** Conteúdo do infDPS no leiaute do ambiente (2 = produção restrita) */
function conteudo(e: EntradaDps) {
  const restrita = e.ambiente === 2;
  const p = e.prestador;
  const mei = p.opSimpNac === 2;

  const prest =
    `<prest>${documento(p)}${el('IM', soDigitos(p.inscricaoMunicipal) || p.inscricaoMunicipal)}${el('fone', soDigitos(p.fone).length >= 6 ? soDigitos(p.fone) : '')}${el('email', p.email)}` +
    `<regTrib>${el('opSimpNac', p.opSimpNac)}${p.opSimpNac === 3 ? el('regApTribSN', p.regApTribSN ?? 1) : ''}${el('regEspTrib', mei ? 0 : p.regEspTrib)}</regTrib></prest>`;

  const t = e.tomador;
  const toma = t
    ? `<toma>${documento(t)}${el('IM', t.inscricaoMunicipal)}${el('xNome', texto(t.nome, 300))}${endereco(t.endereco)}` +
      `${el('fone', soDigitos(t.fone).length >= 6 ? soDigitos(t.fone).slice(0, 20) : '')}${el('email', texto(t.email, 80))}</toma>`
    : '';

  const s = e.servico;
  const descricao = el('xDescServ', texto(s.descricao, 2000));
  const cServ = restrita
    ? `<cServ>${el('cTribNac', s.cTribNac)}${el('cTribMun', s.cTribMun)}${el('cNBS', s.cNBS)}${descricao}</cServ>`
    : `<cServ>${el('cTribNac', s.cTribNac)}${el('cTribMun', s.cTribMun)}${descricao}${el('cNBS', s.cNBS)}</cServ>`;
  const compl = el('xPed', texto(s.pedido, 60)) + el('xInfComp', texto(s.infComplementares, 2000));
  const serv = `<serv><locPrest>${el('cLocPrestacao', s.localPrestacao)}</locPrest>${cServ}${compl ? `<infoCompl>${compl}</infoCompl>` : ''}</serv>`;

  const v = e.valores;
  const descontos = (v.descontoIncondicionado ?? 0) > 0 || (v.descontoCondicionado ?? 0) > 0;
  const i = e.iss;
  const aliquota = !mei && i.tribISSQN === 1 && i.aliquota ? dec(i.aliquota) : '';
  const tribMun =
    `<tribMun>${el('tribISSQN', i.tribISSQN)}${i.tribISSQN === 2 ? el('tpImunidade', i.tpImunidade ?? 0) : ''}` +
    `${el('tpRetISSQN', mei || i.tribISSQN !== 1 ? 1 : i.tpRetISSQN)}${el('pAliq', aliquota)}</tribMun>`;
  const valores =
    `<valores><vServPrest>${el('vServ', dec(v.servico))}</vServPrest>` +
    (descontos && !mei
      ? `<vDescCondIncond>${(v.descontoIncondicionado ?? 0) > 0 ? el('vDescIncond', dec(v.descontoIncondicionado!)) : ''}${(v.descontoCondicionado ?? 0) > 0 ? el('vDescCond', dec(v.descontoCondicionado!)) : ''}</vDescCondIncond>`
      : '') +
    `<trib>${tribMun}${totalTributos(e)}</trib></valores>`;

  return (
    `${el('tpAmb', e.ambiente)}${el('dhEmi', e.dhEmi)}${el('verAplic', VERSAO_APLICATIVO)}${el('serie', e.serie)}${el('nDPS', e.numero)}` +
    `${el('dCompet', e.competencia)}<tpEmit>1</tpEmit>${restrita ? '<finNFSe>0</finNFSe>' : ''}${el('cLocEmi', e.municipioEmissor)}` +
    `${prest}${toma}${restrita ? '<indDest>0</indDest>' : ''}${serv}${valores}`
  );
}

/** DPS sem assinatura (Id + XML) */
export function montarDps(e: EntradaDps) {
  const id = idDps(e);
  const corpo = conteudo(e);
  return { id, corpo, xml: `<DPS xmlns="${NS_NFSE}" versao="${VERSAO_DPS}"><infDPS Id="${id}">${corpo}</infDPS></DPS>` };
}

/** DPS assinada com o certificado A1 da empresa, pronta para a Sefin Nacional */
export function dpsAssinada(e: EntradaDps, pem: Pem, cripto: Cripto) {
  const { id, corpo } = montarDps(e);
  // Forma canônica do infDPS: herda o namespace do DPS, declarado antes do Id
  const canonico = `<infDPS xmlns="${NS_NFSE}" Id="${id}">${corpo}</infDPS>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><DPS xmlns="${NS_NFSE}" versao="${VERSAO_DPS}"><infDPS Id="${id}">${corpo}</infDPS>${assinaturaXml(cripto, id, canonico, pem.key, pem.cert)}</DPS>`;
  return { id, xml };
}

/** Pedido de registro do evento de cancelamento (e101101), assinado */
export function cancelamentoAssinado(
  e: { ambiente: Ambiente; dhEvento: string; cnpj?: string; cpf?: string; chave: string; motivo: 1 | 2 | 9; justificativa: string },
  pem: Pem,
  cripto: Cripto,
) {
  const id = `PRE${e.chave}101101`;
  const autor = soDigitos(e.cnpj) ? el('CNPJAutor', soDigitos(e.cnpj)) : el('CPFAutor', soDigitos(e.cpf));
  const corpo =
    `${el('tpAmb', e.ambiente)}${el('verAplic', VERSAO_APLICATIVO)}${el('dhEvento', e.dhEvento)}${autor}${el('chNFSe', e.chave)}` +
    `<e101101><xDesc>Cancelamento de NFS-e</xDesc>${el('cMotivo', e.motivo)}${el('xMotivo', texto(e.justificativa, 255))}</e101101>`;
  const canonico = `<infPedReg xmlns="${NS_NFSE}" Id="${id}">${corpo}</infPedReg>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><pedRegEvento xmlns="${NS_NFSE}" versao="${VERSAO_DPS}"><infPedReg Id="${id}">${corpo}</infPedReg>${assinaturaXml(cripto, id, canonico, pem.key, pem.cert)}</pedRegEvento>`;
  return { id, xml };
}

/** Data e hora de Brasília (UTC−3), um minuto no passado: a emissão não pode ser posterior ao processamento */
export function agoraBrasilia(d = new Date(Date.now() - 60_000)) {
  return new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 19) + '-03:00';
}
