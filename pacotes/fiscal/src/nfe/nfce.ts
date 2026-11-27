import type { Ambiente } from '../nfse/dps.js';
import type { Cripto, Pem } from '../plataforma.js';
import { assinaturaXml } from '../xml/xmldsig.js';
import { el, soDigitos, texto, v2, vPerc, vQtd, vUnit } from './formato.js';
import { CODIGO_UF, urlChaveNfce, urlQrCodeNfce, type Uf } from './uf.js';

/*
 * NFC-e (modelo 65), leiaute 4.00 (MOC + NT 2025.001): monta o infNFe, assina e acrescenta o QR Code.
 * Esquema conferido com o pacote de liberação vigente (nfe_v4.00.xsd com qrCode de 60 a 1000 posições e o grupo
 * IBSCBS opcional), em `esquemas/nfe`.
 *
 * Regras aplicadas aqui:
 *  - consumidor final presencial (indFinal 1, indPres 1 por padrão), sem frete (modFrete 9), sem intermediador;
 *  - homologação: a descrição do 1º item é a frase obrigatória de homologação;
 *  - pagamento: cartão (03, 04) e Pix (17) levam o grupo `card` (RV YA04-10); "Outros" (99) leva a descrição; troco é
 *    o que passar do total;
 *  - contingência off-line (tpEmis 9): dhCont e xJust no ide; a chave muda (o tpEmis faz parte dela);
 *  - QR Code versão 3 (NT 2025.001): online `chave|3|tpAmb`; em contingência
 *    `chave|3|tpAmb|dia|vNF|tpIdDest|idDest|assinatura`, com a assinatura RSA-SHA1 (base64) dos 7 primeiros
 *    parâmetros pelo mesmo certificado da nota. A versão 2 (com CSC) continua disponível para UF que ainda não
 *    aceite a 3 (rejeição 407). O QR Code fica no infNFeSupl, fora da assinatura: dá para trocar sem assinar de novo.
 * Os tributos chegam calculados por item (CSOSN/CST e alíquotas vêm do grupo tributário do produto na API).
 * IBS/CBS (reforma tributária, NT 2025.002): grupo IBSCBS por item e IBSCBSTot no total, por padrão só no regime normal
 * (CRT 3); base = item sem ICMS, PIS e COFINS (transição); alíquotas de 2026 (IBS 0,1% UF / 0% município, CBS 0,9%).
 * Em 2026 o IBS/CBS não soma ao vNF (é destacado, não cobrado).
 */

export const NS_NFE = 'http://www.portalfiscal.inf.br/nfe';
export const VERSAO_NFE = '4.00';
export const VERSAO_APLICATIVO_NFE = 'RinocodeERP-1.0';
export const TEXTO_HOMOLOGACAO = 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

/** Origem da mercadoria (0 = nacional … 8) */
export type Origem = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type IcmsNfce =
  /** Simples Nacional */
  | { csosn: '102' | '103' | '300' | '400' | '500' | '900' }
  | { csosn: '101'; pCredSN: number }
  /** Regime normal */
  | { cst: '00'; aliquota: number; fcp?: number }
  | { cst: '20'; aliquota: number; reducaoBase: number; fcp?: number }
  | { cst: '40' | '41' | '50' | '60' };

export type PisCofinsNfce =
  /** 01/02: alíquota sobre a base */
  | { cst: '01' | '02'; aliquota: number }
  /** 04 a 09: não tributado */
  | { cst: '04' | '05' | '06' | '07' | '08' | '09' }
  /** 49 a 99: outras operações (alíquota opcional, 0 se não houver) */
  | { cst: '49' | '50' | '51' | '52' | '53' | '54' | '55' | '56' | '60' | '61' | '62' | '63' | '64' | '65' | '66' | '67' | '70' | '71' | '72' | '73' | '74' | '75' | '98' | '99'; aliquota?: number };

/**
 * IBS/CBS do item (reforma tributária, NT 2025.002): CST e cClassTrib da tabela nacional. CST 000 (integral) e 200
 * (com redução: percentuais de redução da cClassTrib) calculam; 400/410 (isenção, imunidade, não incidência) só
 * identificam. Sem isto, com o grupo ligado na nota: CST 000 e cClassTrib 000001.
 */
export interface IbsCbsItem {
  cst: string;
  cClassTrib: string;
  reducaoIbs?: number;
  reducaoCbs?: number;
}

/** Alíquotas do IBS (estadual e municipal) e da CBS; em 2026, as de teste (LC 214/2025): 0,1% / 0% / 0,9% */
export interface AliquotasIbsCbs {
  ibsUf: number;
  ibsMun: number;
  cbs: number;
}
export const ALIQUOTAS_IBS_CBS_2026: AliquotasIbsCbs = { ibsUf: 0.1, ibsMun: 0, cbs: 0.9 };

export interface ItemNfce {
  codigo: string;
  descricao: string;
  /** GTIN (8, 12, 13 ou 14 dígitos); sem GTIN = "SEM GTIN" */
  gtin?: string;
  ncm: string;
  cest?: string;
  /** Indicador de escala relevante, quando há CEST (padrão S) */
  indEscala?: 'S' | 'N';
  /** Código de benefício fiscal (UF que exige) */
  cBenef?: string;
  /** CFOP de saída dentro do estado (5xxx) */
  cfop: string;
  unidade: string;
  quantidade: number;
  valorUnitario: number;
  /** Desconto do item (rateio do desconto da venda) */
  desconto?: number;
  /** Outras despesas acessórias do item */
  outras?: number;
  origem: Origem;
  icms: IcmsNfce;
  pis: PisCofinsNfce;
  cofins: PisCofinsNfce;
  /** Valor aproximado dos tributos (Lei 12.741) */
  totalTributos?: number;
  informacoesAdicionais?: string;
  ibsCbs?: IbsCbsItem;
}

/** Meio de pagamento (tPag) */
export type MeioPagamento = '01' | '02' | '03' | '04' | '05' | '10' | '11' | '12' | '13' | '15' | '16' | '17' | '18' | '19' | '20' | '21' | '22' | '90' | '91' | '99';

export interface PagamentoNfce {
  meio: MeioPagamento;
  valor: number;
  /** Descrição do meio (obrigatória em 99 - Outros) */
  descricao?: string;
  /** Cartão / Pix: integrado ao sistema (1, exige CNPJ da credenciadora e autorização) ou não (2, maquininha) */
  cartao?: { integrado: boolean; cnpjCredenciadora?: string; bandeira?: string; autorizacao?: string };
}

export interface EnderecoNfe {
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  /** Código IBGE do município */
  codigoMunicipio: string;
  municipio: string;
  uf: Uf;
  cep: string;
  fone?: string;
}

export interface EntradaNfce {
  ambiente: Ambiente;
  serie: number;
  numero: number;
  /** Código numérico da chave (8 dígitos); sem ele, sorteado */
  codigoNumerico?: string;
  /** AAAA-MM-DDThh:mm:ss±hh:mm */
  dhEmi: string;
  naturezaOperacao?: string;
  /** 1 = presencial (padrão); 4 = entrega em domicílio */
  presenca?: 1 | 4;
  /** Contingência off-line (tpEmis 9) */
  contingencia?: { dhCont: string; justificativa: string };
  emitente: {
    cnpj: string;
    /** Só dígitos ou "ISENTO" (o esquema aceita; a SEFAZ decide pelo cadastro) */
    ie: string;
    razaoSocial: string;
    nomeFantasia?: string;
    /** 1 = Simples Nacional; 2 = Simples, excesso de sublimite; 3 = regime normal; 4 = MEI */
    crt: 1 | 2 | 3 | 4;
    endereco: EnderecoNfe;
  };
  destinatario?: { cpf?: string; cnpj?: string; idEstrangeiro?: string; nome?: string; email?: string };
  itens: ItemNfce[];
  pagamentos: PagamentoNfce[];
  informacoesComplementares?: string;
  responsavelTecnico?: { cnpj: string; contato: string; email: string; fone: string };
  /**
   * Grupo IBS/CBS. Padrão: só no regime normal (CRT 3), obrigatório pela NT 2025.002; Simples e MEI a partir de
   * 2027. `true`/`false` força; as alíquotas padrão são as de 2026.
   */
  ibsCbs?: boolean | { aliquotas?: AliquotasIbsCbs };
}

export interface OpcoesQrCode {
  /** Padrão: 3 (sem CSC) */
  versao?: 2 | 3;
  /** QR Code versão 2: identificador e código do CSC */
  csc?: { id: string; codigo: string };
  /** Troca os endereços da UF (ex.: a UF mudou e a tabela ainda não) */
  urlQrCode?: string;
  urlChave?: string;
}

export interface TotaisNfce {
  /** Totais do IBS/CBS (zero quando o grupo não vai na nota) */
  vBCIBSCBS: number;
  vIBSUF: number;
  vIBSMun: number;
  vCBS: number;
  vProd: number;
  vDesc: number;
  vOutro: number;
  vBC: number;
  vICMS: number;
  vFCP: number;
  vPIS: number;
  vCOFINS: number;
  vNF: number;
  vTotTrib: number;
  vTroco: number;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/* ---------- Chave de acesso ---------- */

/** Dígito verificador da chave (módulo 11, pesos 2 a 9 da direita para a esquerda) */
export function digitoChave(chave43: string) {
  let soma = 0;
  for (let i = chave43.length - 1, peso = 2; i >= 0; i--, peso = peso === 9 ? 2 : peso + 1) soma += Number(chave43[i]) * peso;
  const resto = soma % 11;
  return resto < 2 ? 0 : 11 - resto;
}

/** cNF sorteado: 8 dígitos, diferente do número da nota */
export function codigoNumericoAleatorio(numero: number, aleatorio = Math.random) {
  for (;;) {
    const c = String(Math.floor(aleatorio() * 1e8)).padStart(8, '0');
    if (Number(c) !== numero && !/^(\d)\1{7}$/.test(c)) return c;
  }
}

export function chaveAcesso(p: { uf: Uf; dhEmi: string; cnpj: string; modelo: 55 | 65; serie: number; numero: number; tpEmis: number; codigoNumerico: string }) {
  const aamm = p.dhEmi.slice(2, 4) + p.dhEmi.slice(5, 7);
  const base =
    String(CODIGO_UF[p.uf]).padStart(2, '0') +
    aamm +
    soDigitos(p.cnpj).padStart(14, '0') +
    String(p.modelo) +
    String(p.serie).padStart(3, '0') +
    String(p.numero).padStart(9, '0') +
    String(p.tpEmis) +
    p.codigoNumerico.padStart(8, '0');
  return base + digitoChave(base);
}

/* ---------- Tributos do item ---------- */

function grupoIcms(it: ItemNfce, base: number) {
  const o = `<orig>${it.origem}</orig>`;
  const i = it.icms;
  if ('csosn' in i) {
    if (i.csosn === '101') {
      const vCred = r2((base * i.pCredSN) / 100);
      return { xml: `<ICMSSN101>${o}<CSOSN>101</CSOSN><pCredSN>${vPerc(i.pCredSN)}</pCredSN><vCredICMSSN>${v2(vCred)}</vCredICMSSN></ICMSSN101>`, vBC: 0, vICMS: 0, vFCP: 0 };
    }
    const grupo = i.csosn === '500' ? 'ICMSSN500' : i.csosn === '900' ? 'ICMSSN900' : 'ICMSSN102';
    return { xml: `<${grupo}>${o}<CSOSN>${i.csosn}</CSOSN></${grupo}>`, vBC: 0, vICMS: 0, vFCP: 0 };
  }
  if (i.cst === '00' || i.cst === '20') {
    const vBC = i.cst === '20' ? r2(base * (1 - i.reducaoBase / 100)) : r2(base);
    const vICMS = r2((vBC * i.aliquota) / 100);
    const vFCP = i.fcp ? r2((vBC * i.fcp) / 100) : 0;
    if (i.cst === '00') {
      const fcp = i.fcp ? `<pFCP>${vPerc(i.fcp)}</pFCP><vFCP>${v2(vFCP)}</vFCP>` : '';
      return { xml: `<ICMS00>${o}<CST>00</CST><modBC>3</modBC><vBC>${v2(vBC)}</vBC><pICMS>${vPerc(i.aliquota)}</pICMS><vICMS>${v2(vICMS)}</vICMS>${fcp}</ICMS00>`, vBC, vICMS, vFCP };
    }
    const fcp = i.fcp ? `<vBCFCP>${v2(vBC)}</vBCFCP><pFCP>${vPerc(i.fcp)}</pFCP><vFCP>${v2(vFCP)}</vFCP>` : '';
    return {
      xml: `<ICMS20>${o}<CST>20</CST><modBC>3</modBC><pRedBC>${vPerc(i.reducaoBase)}</pRedBC><vBC>${v2(vBC)}</vBC><pICMS>${vPerc(i.aliquota)}</pICMS><vICMS>${v2(vICMS)}</vICMS>${fcp}</ICMS20>`,
      vBC,
      vICMS,
      vFCP,
    };
  }
  const grupo = i.cst === '60' ? 'ICMS60' : 'ICMS40';
  return { xml: `<${grupo}>${o}<CST>${i.cst}</CST></${grupo}>`, vBC: 0, vICMS: 0, vFCP: 0 };
}

function grupoPisCofins(tipo: 'PIS' | 'COFINS', t: PisCofinsNfce, base: number) {
  const n = Number(t.cst);
  if (n === 1 || n === 2) {
    const a = (t as { aliquota: number }).aliquota;
    const v = r2((base * a) / 100);
    return { xml: `<${tipo}><${tipo}Aliq><CST>${t.cst}</CST><vBC>${v2(base)}</vBC><p${tipo}>${vPerc(a)}</p${tipo}><v${tipo}>${v2(v)}</v${tipo}></${tipo}Aliq></${tipo}>`, valor: v };
  }
  if (n >= 4 && n <= 9) return { xml: `<${tipo}><${tipo}NT><CST>${t.cst}</CST></${tipo}NT></${tipo}>`, valor: 0 };
  const a = (t as { aliquota?: number }).aliquota ?? 0;
  const v = r2((base * a) / 100);
  return { xml: `<${tipo}><${tipo}Outr><CST>${t.cst}</CST><vBC>${v2(a ? base : 0)}</vBC><p${tipo}>${vPerc(a)}</p${tipo}><v${tipo}>${v2(v)}</v${tipo}></${tipo}Outr></${tipo}>`, valor: v };
}

const CST_IBS_CBS_CALCULA = ['000', '200'];
const CST_IBS_CBS_SEM_VALOR = ['400', '410'];

/** Grupo IBSCBS do item: base sem ICMS, PIS e COFINS (regra da transição) */
function grupoIbsCbs(t: IbsCbsItem, base: number, a: AliquotasIbsCbs) {
  const cst = soDigitos(t.cst).padStart(3, '0');
  const cClassTrib = soDigitos(t.cClassTrib).padStart(6, '0');
  if (CST_IBS_CBS_SEM_VALOR.includes(cst)) return { xml: `<IBSCBS><CST>${cst}</CST><cClassTrib>${cClassTrib}</cClassTrib></IBSCBS>`, vBC: 0, vIBSUF: 0, vIBSMun: 0, vCBS: 0 };
  if (!CST_IBS_CBS_CALCULA.includes(cst)) throw new Error(`CST de IBS/CBS ${cst} ainda não aceito na NFC-e`);
  const reduz = cst === '200';
  const parte = (p: number, reducao: number | undefined, tag: string) => {
    const efetiva = reduz ? r2Perc(p * (1 - (reducao ?? 0) / 100)) : p;
    const valor = r2((base * efetiva) / 100);
    const gRed = reduz ? `<gRed><pRedAliq>${vPerc(reducao ?? 0)}</pRedAliq><pAliqEfet>${vPerc(efetiva)}</pAliqEfet></gRed>` : '';
    return { valor, xml: `<p${tag}>${vPerc(p)}</p${tag}>${gRed}<v${tag}>${v2(valor)}</v${tag}>` };
  };
  const uf = parte(a.ibsUf, t.reducaoIbs, 'IBSUF');
  const mun = parte(a.ibsMun, t.reducaoIbs, 'IBSMun');
  const cbs = parte(a.cbs, t.reducaoCbs, 'CBS');
  return {
    xml:
      `<IBSCBS><CST>${cst}</CST><cClassTrib>${cClassTrib}</cClassTrib><gIBSCBS><vBC>${v2(base)}</vBC>` +
      `<gIBSUF>${uf.xml}</gIBSUF><gIBSMun>${mun.xml}</gIBSMun><vIBS>${v2(uf.valor + mun.valor)}</vIBS><gCBS>${cbs.xml}</gCBS></gIBSCBS></IBSCBS>`,
    vBC: base,
    vIBSUF: uf.valor,
    vIBSMun: mun.valor,
    vCBS: cbs.valor,
  };
}

const r2Perc = (n: number) => Math.round((n + Number.EPSILON) * 10000) / 10000;

/* ---------- Montagem ---------- */

const MEIOS_CARTAO = new Set<MeioPagamento>(['03', '04', '17']);

function gtinOuSem(g?: string) {
  const d = soDigitos(g ?? '');
  return [8, 12, 13, 14].includes(d.length) && !/^0+$/.test(d) ? d : 'SEM GTIN';
}

function endereco(tag: 'enderEmit' | 'enderDest', e: EnderecoNfe) {
  const fone = soDigitos(e.fone ?? '');
  return (
    `<${tag}>${el('xLgr', texto(e.logradouro, 60))}${el('nro', texto(e.numero, 60) || 'S/N')}${el('xCpl', texto(e.complemento, 60))}${el('xBairro', texto(e.bairro, 60))}` +
    `${el('cMun', soDigitos(e.codigoMunicipio))}${el('xMun', texto(e.municipio, 60))}${el('UF', e.uf)}${el('CEP', soDigitos(e.cep))}<cPais>1058</cPais><xPais>BRASIL</xPais>` +
    `${fone.length >= 6 ? el('fone', fone.slice(0, 14)) : ''}</${tag}>`
  );
}

/** Monta o infNFe (sem assinatura) e calcula os totais */
export function montarNfce(e: EntradaNfce) {
  if (!e.itens.length) throw new Error('A NFC-e precisa de pelo menos um item');
  if (!e.pagamentos.length) throw new Error('A NFC-e precisa de pelo menos um pagamento');
  const uf = e.emitente.endereco.uf;
  const tpEmis = e.contingencia ? 9 : 1;
  const cNF = e.codigoNumerico ?? codigoNumericoAleatorio(e.numero);
  const chave = chaveAcesso({ uf, dhEmi: e.dhEmi, cnpj: e.emitente.cnpj, modelo: 65, serie: e.serie, numero: e.numero, tpEmis, codigoNumerico: cNF });
  const id = `NFe${chave}`;

  const t: TotaisNfce = { vBCIBSCBS: 0, vIBSUF: 0, vIBSMun: 0, vCBS: 0, vProd: 0, vDesc: 0, vOutro: 0, vBC: 0, vICMS: 0, vFCP: 0, vPIS: 0, vCOFINS: 0, vNF: 0, vTotTrib: 0, vTroco: 0 };
  // IBS/CBS: regime normal por padrão (NT 2025.002); Simples e MEI só se pedirem
  const comIbsCbs = e.ibsCbs === undefined ? e.emitente.crt === 3 : !!e.ibsCbs;
  const aliquotasIbsCbs = (typeof e.ibsCbs === 'object' && e.ibsCbs.aliquotas) || ALIQUOTAS_IBS_CBS_2026;
  const det = e.itens
    .map((it, i) => {
      const vProd = r2(it.quantidade * it.valorUnitario);
      const vDesc = r2(it.desconto ?? 0);
      const vOutro = r2(it.outras ?? 0);
      // Base do ICMS: produto + outras despesas − desconto; PIS/COFINS sobre o produto − desconto
      const base = r2(vProd + vOutro - vDesc);
      const icms = grupoIcms(it, base);
      const pis = grupoPisCofins('PIS', it.pis, r2(vProd - vDesc));
      const cofins = grupoPisCofins('COFINS', it.cofins, r2(vProd - vDesc));
      const ibsCbs = comIbsCbs
        ? grupoIbsCbs(it.ibsCbs ?? { cst: '000', cClassTrib: '000001' }, r2(base - icms.vICMS - icms.vFCP - pis.valor - cofins.valor), aliquotasIbsCbs)
        : null;
      if (ibsCbs) {
        t.vBCIBSCBS += ibsCbs.vBC;
        t.vIBSUF += ibsCbs.vIBSUF;
        t.vIBSMun += ibsCbs.vIBSMun;
        t.vCBS += ibsCbs.vCBS;
      }
      t.vProd += vProd;
      t.vDesc += vDesc;
      t.vOutro += vOutro;
      t.vBC += icms.vBC;
      t.vICMS += icms.vICMS;
      t.vFCP += icms.vFCP;
      t.vPIS += pis.valor;
      t.vCOFINS += cofins.valor;
      t.vTotTrib += r2(it.totalTributos ?? 0);
      const gtin = gtinOuSem(it.gtin);
      const descricao = e.ambiente === 2 && i === 0 ? TEXTO_HOMOLOGACAO : texto(it.descricao, 120);
      const cest = soDigitos(it.cest ?? '');
      const prod =
        `<prod>${el('cProd', texto(it.codigo, 60))}<cEAN>${gtin}</cEAN>${el('xProd', descricao)}${el('NCM', soDigitos(it.ncm))}` +
        (cest ? `${el('CEST', cest)}${el('indEscala', it.indEscala ?? 'S')}` : '') +
        `${el('cBenef', it.cBenef)}${el('CFOP', soDigitos(it.cfop))}${el('uCom', texto(it.unidade, 6))}<qCom>${vQtd(it.quantidade)}</qCom><vUnCom>${vUnit(it.valorUnitario)}</vUnCom>` +
        `<vProd>${v2(vProd)}</vProd><cEANTrib>${gtin}</cEANTrib>${el('uTrib', texto(it.unidade, 6))}<qTrib>${vQtd(it.quantidade)}</qTrib><vUnTrib>${vUnit(it.valorUnitario)}</vUnTrib>` +
        `${vDesc > 0 ? `<vDesc>${v2(vDesc)}</vDesc>` : ''}${vOutro > 0 ? `<vOutro>${v2(vOutro)}</vOutro>` : ''}<indTot>1</indTot></prod>`;
      const imposto = `<imposto>${it.totalTributos ? `<vTotTrib>${v2(it.totalTributos)}</vTotTrib>` : ''}<ICMS>${icms.xml}</ICMS>${pis.xml}${cofins.xml}${ibsCbs?.xml ?? ''}</imposto>`;
      return `<det nItem="${i + 1}">${prod}${imposto}${el('infAdProd', texto(it.informacoesAdicionais, 500))}</det>`;
    })
    .join('');

  for (const k of Object.keys(t) as (keyof TotaisNfce)[]) t[k] = r2(t[k]);
  t.vNF = r2(t.vProd - t.vDesc + t.vOutro);
  const pago = r2(e.pagamentos.reduce((s, p) => s + p.valor, 0));
  if (Math.round(pago * 100) < Math.round(t.vNF * 100) && !e.pagamentos.every((p) => p.meio === '90'))
    throw new Error(`Os pagamentos (${v2(pago)}) não cobrem o total da nota (${v2(t.vNF)})`);
  t.vTroco = Math.max(0, r2(pago - t.vNF));

  const em = e.emitente;
  const ide =
    `<ide><cUF>${CODIGO_UF[uf]}</cUF><cNF>${cNF}</cNF>${el('natOp', texto(e.naturezaOperacao || 'VENDA', 60))}<mod>65</mod><serie>${e.serie}</serie><nNF>${e.numero}</nNF>` +
    `<dhEmi>${e.dhEmi}</dhEmi><tpNF>1</tpNF><idDest>1</idDest>${el('cMunFG', soDigitos(em.endereco.codigoMunicipio))}<tpImp>4</tpImp><tpEmis>${tpEmis}</tpEmis>` +
    `<cDV>${chave.slice(-1)}</cDV><tpAmb>${e.ambiente}</tpAmb><finNFe>1</finNFe><indFinal>1</indFinal><indPres>${e.presenca ?? 1}</indPres><indIntermed>0</indIntermed>` +
    `<procEmi>0</procEmi><verProc>${VERSAO_APLICATIVO_NFE}</verProc>` +
    (e.contingencia ? `<dhCont>${e.contingencia.dhCont}</dhCont>${el('xJust', texto(e.contingencia.justificativa, 256))}` : '') +
    `</ide>`;
  const emit =
    `<emit>${el('CNPJ', soDigitos(em.cnpj))}${el('xNome', texto(em.razaoSocial, 60))}${el('xFant', texto(em.nomeFantasia, 60))}${endereco('enderEmit', em.endereco)}` +
    `${el('IE', /isento/i.test(em.ie) ? 'ISENTO' : soDigitos(em.ie))}<CRT>${em.crt}</CRT></emit>`;

  const d = e.destinatario;
  const docDest = d ? (soDigitos(d.cnpj ?? '') ? el('CNPJ', soDigitos(d.cnpj!)) : soDigitos(d.cpf ?? '') ? el('CPF', soDigitos(d.cpf!)) : d.idEstrangeiro ? el('idEstrangeiro', texto(d.idEstrangeiro, 20)) : '') : '';
  const dest = docDest ? `<dest>${docDest}${el('xNome', texto(d!.nome, 60))}<indIEDest>9</indIEDest>${el('email', texto(d!.email, 60))}</dest>` : '';

  const total =
    `<total><ICMSTot><vBC>${v2(t.vBC)}</vBC><vICMS>${v2(t.vICMS)}</vICMS><vICMSDeson>0.00</vICMSDeson><vFCP>${v2(t.vFCP)}</vFCP><vBCST>0.00</vBCST><vST>0.00</vST>` +
    `<vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet><vProd>${v2(t.vProd)}</vProd><vFrete>0.00</vFrete><vSeg>0.00</vSeg><vDesc>${v2(t.vDesc)}</vDesc><vII>0.00</vII>` +
    `<vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>${v2(t.vPIS)}</vPIS><vCOFINS>${v2(t.vCOFINS)}</vCOFINS><vOutro>${v2(t.vOutro)}</vOutro><vNF>${v2(t.vNF)}</vNF>` +
    `${t.vTotTrib ? `<vTotTrib>${v2(t.vTotTrib)}</vTotTrib>` : ''}</ICMSTot>` +
    (comIbsCbs
      ? `<IBSCBSTot><vBCIBSCBS>${v2(t.vBCIBSCBS)}</vBCIBSCBS><gIBS><gIBSUF><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSUF>${v2(t.vIBSUF)}</vIBSUF></gIBSUF>` +
        `<gIBSMun><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSMun>${v2(t.vIBSMun)}</vIBSMun></gIBSMun><vIBS>${v2(t.vIBSUF + t.vIBSMun)}</vIBS><vCredPres>0.00</vCredPres><vCredPresCondSus>0.00</vCredPresCondSus></gIBS>` +
        `<gCBS><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vCBS>${v2(t.vCBS)}</vCBS><vCredPres>0.00</vCredPres><vCredPresCondSus>0.00</vCredPresCondSus></gCBS></IBSCBSTot>`
      : '') +
    `</total>`;

  const detPag = e.pagamentos
    .map((p) => {
      const c = p.cartao;
      const card = MEIOS_CARTAO.has(p.meio)
        ? `<card><tpIntegra>${c?.integrado ? 1 : 2}</tpIntegra>${el('CNPJ', soDigitos(c?.cnpjCredenciadora ?? ''))}${el('tBand', c?.bandeira)}${el('cAut', texto(c?.autorizacao, 128))}</card>`
        : '';
      const xPag = p.meio === '99' ? el('xPag', texto(p.descricao || 'Outros', 60)) : '';
      return `<detPag><indPag>0</indPag><tPag>${p.meio}</tPag>${xPag}<vPag>${v2(p.meio === '90' ? 0 : p.valor)}</vPag>${card}</detPag>`;
    })
    .join('');
  const pag = `<pag>${detPag}${t.vTroco > 0 ? `<vTroco>${v2(t.vTroco)}</vTroco>` : ''}</pag>`;

  const infAdic = e.informacoesComplementares ? `<infAdic>${el('infCpl', texto(e.informacoesComplementares, 5000))}</infAdic>` : '';
  const rt = e.responsavelTecnico;
  const infRespTec = rt
    ? `<infRespTec>${el('CNPJ', soDigitos(rt.cnpj))}${el('xContato', texto(rt.contato, 60))}${el('email', texto(rt.email, 60))}${el('fone', soDigitos(rt.fone).slice(0, 14))}</infRespTec>`
    : '';

  const corpo = `${ide}${emit}${dest}${det}${total}<transp><modFrete>9</modFrete></transp>${pag}${infAdic}${infRespTec}`;
  return { id, chave, tpEmis, codigoNumerico: cNF, corpo, totais: t };
}

/* ---------- QR Code ---------- */

const hexDoTexto = (s: string) => Array.from(s, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');

export interface DadosQrCode {
  chave: string;
  ambiente: Ambiente;
  uf: Uf;
  dhEmi: string;
  vNF: number;
  tpEmis: number;
  destinatario?: EntradaNfce['destinatario'];
  /** DigestValue da assinatura (QR Code 2 em contingência) */
  digestValue: string;
}

/** Texto do QR Code (sem a URL) e a URL completa */
export function qrCodeNfce(d: DadosQrCode, opcoes: OpcoesQrCode, pem: Pem, cripto: Cripto) {
  const versao = opcoes.versao ?? 3;
  const url = opcoes.urlQrCode ?? urlQrCodeNfce(d.uf, d.ambiente);
  const offline = d.tpEmis === 9;
  const dia = d.dhEmi.slice(8, 10);
  const vNF = v2(d.vNF);
  let p: string;
  if (versao === 3) {
    if (!offline) p = `${d.chave}|3|${d.ambiente}`;
    else {
      const dest = d.destinatario;
      const cnpj = soDigitos(dest?.cnpj ?? '');
      const cpf = soDigitos(dest?.cpf ?? '');
      // Destinatário estrangeiro ou não identificado: só os separadores
      const [tp, idDest] = cnpj ? ['1', cnpj] : cpf ? ['2', cpf] : dest?.idEstrangeiro ? ['3', ''] : ['', ''];
      const base = `${d.chave}|3|${d.ambiente}|${dia}|${vNF}|${tp}|${idDest}`;
      p = `${base}|${cripto.assinarRsaSha1Base64(base, pem.key)}`;
    }
  } else {
    if (!opcoes.csc?.id || !opcoes.csc.codigo) throw new Error('O QR Code versão 2 precisa do CSC (identificador e código)');
    const idCsc = String(Number(soDigitos(opcoes.csc.id)));
    const base = offline ? `${d.chave}|2|${d.ambiente}|${dia}|${vNF}|${hexDoTexto(d.digestValue)}|${idCsc}` : `${d.chave}|2|${d.ambiente}|${idCsc}`;
    p = `${base}|${cripto.sha1Hex(base + opcoes.csc.codigo).toUpperCase()}`;
  }
  return { qrCode: `${url}?p=${p}`, urlChave: opcoes.urlChave ?? urlChaveNfce(d.uf, d.ambiente) };
}

const infNFeSupl = (q: { qrCode: string; urlChave: string }) => `<infNFeSupl><qrCode>${q.qrCode}</qrCode><urlChave>${q.urlChave}</urlChave></infNFeSupl>`;

/* ---------- Assinatura ---------- */

/** NFC-e pronta para a SEFAZ: assinada e com o QR Code */
export function nfceAssinada(e: EntradaNfce, pem: Pem, cripto: Cripto, opcoes: OpcoesQrCode = {}) {
  const m = montarNfce(e);
  // Forma canônica do infNFe: herda o namespace do NFe; os atributos em ordem (Id antes de versao)
  const canonico = `<infNFe xmlns="${NS_NFE}" Id="${m.id}" versao="${VERSAO_NFE}">${m.corpo}</infNFe>`;
  const assinatura = assinaturaXml(cripto, m.id, canonico, pem.key, pem.cert);
  const digestValue = assinatura.match(/<DigestValue>([^<]+)<\/DigestValue>/)![1];
  const qr = qrCodeNfce(
    { chave: m.chave, ambiente: e.ambiente, uf: e.emitente.endereco.uf, dhEmi: e.dhEmi, vNF: m.totais.vNF, tpEmis: m.tpEmis, destinatario: e.destinatario, digestValue },
    opcoes,
    pem,
    cripto,
  );
  const xml = `<NFe xmlns="${NS_NFE}"><infNFe Id="${m.id}" versao="${VERSAO_NFE}">${m.corpo}</infNFe>${infNFeSupl(qr)}${assinatura}</NFe>`;
  return { chave: m.chave, tpEmis: m.tpEmis, codigoNumerico: m.codigoNumerico, xml, digestValue, ...qr, totais: m.totais };
}

/** Troca o QR Code de uma NFC-e já assinada (o infNFeSupl fica fora da assinatura): ex.: UF recusou a versão 3 */
export function trocarQrCode(xmlNfe: string, q: { qrCode: string; urlChave: string }) {
  if (!/<infNFeSupl>[\s\S]*?<\/infNFeSupl>/.test(xmlNfe)) throw new Error('A NFC-e não tem o grupo infNFeSupl');
  return xmlNfe.replace(/<infNFeSupl>[\s\S]*?<\/infNFeSupl>/, infNFeSupl(q));
}
