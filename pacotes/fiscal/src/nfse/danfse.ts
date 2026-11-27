import { DOMParser } from '@xmldom/xmldom';
import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';
import { LOGO_NFSE_PNG, LOGO_NFSE_PROPORCAO } from './logo.js';

/*
 * DANFSe v2.0 gerado pelo próprio sistema a partir do XML da NFS-e autorizada: Nota Técnica SE/CGNFS-e nº 008,
 * v1.02 (14/07/2026), que suspendeu a API de geração do ADN em 03/08/2026. Segue o modelo do Anexo I e o
 * DANFSe do Emissor Nacional:
 * - A4 retrato, numa página; medidas em cm a partir da margem (item 2.4.5);
 * - rótulos de bloco 7 pt negrito caixa alta, rótulos de campo 6 pt negrito, conteúdo 7 pt (Helvetica = Arial);
 * - campo sem informação no XML sai com traço (nota 12); só imprime o que está no XML (item 2.1);
 * - homologação (tpAmb 2): "NFS-e SEM VALIDADE JURÍDICA" em vermelho no cabeçalho; cancelada: marca d'água.
 */

export interface MunicipioDanfse {
  nome: string;
  uf: string;
}
export interface OpcoesDanfse {
  cancelada?: boolean;
  /** Nome e UF dos municípios citados no XML (o XML traz só o código IBGE de alguns) */
  buscarMunicipios: (codigos: number[]) => Promise<Map<number, MunicipioDanfse>>;
}

const URL_CONSULTA = 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';

/* ---------- leitura do XML ---------- */

const filhos = (el: Element | undefined, nome: string): Element[] => {
  const r: Element[] = [];
  if (!el) return r;
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes.item(i) as Element;
    if (n.nodeType === 1 && (n.localName ?? n.nodeName) === nome) r.push(n);
  }
  return r;
};
const no = (el: Element | undefined, caminho: string) => caminho.split('/').reduce<Element | undefined>((a, p) => filhos(a, p)[0], el);
const tx = (el: Element | undefined, caminho: string) => no(el, caminho)?.textContent?.trim() ?? '';
/** Primeiro descendente com o nome (para grupos que mudam de lugar entre os leiautes) */
const desc = (el: Element | undefined, nome: string) => (el ? (el.getElementsByTagName(nome).item(0) as Element | null) ?? undefined : undefined);
const txDesc = (el: Element | undefined, nome: string) => desc(el, nome)?.textContent?.trim() ?? '';
const num = (s: string) => (s === '' ? null : Number(s));

interface Pessoa {
  documento: string;
  im: string;
  fone: string;
  nome: string;
  cMun: string;
  cep: string;
  /** Endereço no exterior: cidade e código postal */
  cidadeExt: string;
  cepExt: string;
  endereco: string;
  email: string;
}

function pessoa(el: Element | undefined, emit?: Element): Pessoa | null {
  if (!el && !emit) return null;
  const end = no(el, 'end');
  const nac = no(end, 'endNac');
  const ext = no(end, 'endExt');
  const endEmit = no(emit, 'enderNac');
  const partes = (e: Element | undefined) => ['xLgr', 'nro', 'xCpl', 'xBairro'].map((t) => tx(e, t)).filter(Boolean).join(', ');
  const cnpj = tx(el, 'CNPJ') || tx(emit, 'CNPJ');
  const cpf = tx(el, 'CPF') || tx(emit, 'CPF');
  return {
    documento: cnpj ? fmtCnpj(cnpj) : cpf ? fmtCpf(cpf) : tx(el, 'NIF'),
    im: tx(el, 'IM') || tx(emit, 'IM'),
    fone: tx(el, 'fone') || tx(emit, 'fone'),
    nome: tx(el, 'xNome') || tx(emit, 'xNome'),
    cMun: tx(nac, 'cMun') || tx(endEmit, 'cMun'),
    cep: tx(nac, 'CEP') || tx(endEmit, 'CEP'),
    cidadeExt: tx(ext, 'xCidade'),
    cepExt: tx(ext, 'cEndPost'),
    endereco: (end && partes(end)) || partes(endEmit),
    email: tx(el, 'email') || tx(emit, 'email'),
  };
}

/* ---------- formatos ---------- */

const so = (s: string) => s.replace(/\D/g, '');
function fmtCnpj(c: string) {
  const d = so(c);
  return d.length === 14 ? `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}` : c;
}
function fmtCpf(c: string) {
  const d = so(c);
  return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : c;
}
function fmtFone(f: string) {
  const d = so(f);
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  return f;
}
const fmtIbge = (c: string) => (c.length === 7 ? `${c.slice(0, 2)}.${c.slice(2)}` : c);
const fmtCep = (c: string) => (so(c).length === 8 ? `${c.slice(0, 2)}.${c.slice(2, 5)}-${c.slice(5)}` : c);
const fmtData = (d: string) => (/^\d{4}-\d{2}-\d{2}/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d);
const fmtDataHora = (d: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(d) ? `${fmtData(d)} ${d.slice(11, 19)}` : d);
const brl = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moeda = (s: string | number | null) => (s === '' || s === null ? '-' : `R$ ${brl(Number(s))}`);
const pct = (s: string) => (s === '' ? '-' : `${brl(Number(s))}%`);
const fmtTribNac = (c: string) => (c.length === 6 ? `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4)}` : c);
const fmtNbs = (c: string) => (c.length === 9 ? `${c[0]}.${c.slice(1, 5)}.${c.slice(5, 7)}.${c.slice(7)}` : c);
const ou = (s: string) => s || '-';

const TP_EMIT: Record<string, string> = { '1': 'Prestador', '2': 'Tomador', '3': 'Intermediário' };
const C_STAT: Record<string, string> = { '100': 'NFS-e Gerada', '101': 'NFS-e de Substituição Gerada', '102': 'NFS-e de Decisão Judicial', '103': 'NFS-e Avulsa', '107': 'NFS-e MEI' };
const FIN_NFSE: Record<string, string> = { '0': 'NFS-e regular' };
const OP_SIMP: Record<string, string> = { '1': 'Não Optante', '2': 'Optante - Microempreendedor Individual (MEI)', '3': 'Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)' };
const REG_AP_SN: Record<string, string> = {
  '1': 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
  '2': 'Regime de apuração dos tributos federais pelo SN e ISSQN por fora do SN conforme respectiva legislação municipal do tributo',
  '3': 'Regime de apuração dos tributos federais e municipal por fora do SN conforme respectivas legislações federal e municipal de cada tributo',
};
const TRIB_ISSQN: Record<string, string> = { '1': 'Operação Tributável', '2': 'Imunidade', '3': 'Exportação de Serviço', '4': 'Não Incidência' };
const REG_ESP: Record<string, string> = {
  '1': 'Ato Cooperado (Cooperativa)', '2': 'Estimativa', '3': 'Microempresa Municipal', '4': 'Notário ou Registrador', '5': 'Profissional Autônomo', '6': 'Sociedade de Profissionais', '9': 'Outros',
};
const TP_IMUNIDADE: Record<string, string> = {
  '0': 'Imunidade (tipo não informado na nota de origem)',
  '1': 'Patrimônio, renda ou serviços, uns dos outros',
  '2': 'Templos de qualquer culto',
  '3': 'Patrimônio, renda ou serviços dos partidos políticos, entidades sindicais, educação e assistência social',
  '4': 'Livros, jornais, periódicos e o papel destinado a sua impressão',
  '5': 'Fonogramas e videofonogramas musicais produzidos no Brasil',
};
const TP_SUSP: Record<string, string> = { '1': 'Exigibilidade Suspensa por Decisão Judicial', '2': 'Exigibilidade Suspensa por Processo Administrativo' };
const TP_BM: Record<string, string> = { '1': 'Isenção', '2': 'Redução da BC em %', '3': 'Redução da BC em R$', '4': 'Alíquota Diferenciada' };
const TP_RET_ISS: Record<string, string> = { '1': 'Não Retido', '2': 'Retido pelo Tomador', '3': 'Retido pelo Intermediário' };
const TP_RET_PISCOFINS: Record<string, string> = {
  '0': 'PIS/COFINS/CSLL Não Retidos', '1': 'PIS/COFINS Retidos', '2': 'PIS/COFINS Não Retidos', '3': 'PIS/COFINS/CSLL Retidos', '4': 'PIS/COFINS Retidos, CSLL Não Retido',
  '5': 'PIS Retido, COFINS/CSLL Não Retido', '6': 'COFINS Retido, PIS/CSLL Não Retido', '7': 'PIS Não Retido, COFINS/CSLL Retidos', '8': 'PIS/COFINS Não Retidos, CSLL Retido',
  '9': 'COFINS Não Retido, PIS/CSLL Retidos',
};

/* ---------- desenho ---------- */

/** Colunas do modelo (cm): 4 de 5,09 com 0,02 entre elas; corpo de 0,30 a 20,70 */
const X = [0.3, 5.41, 10.51, 15.62];
const X_FIM = 20.7;
const LARGURA = X_FIM - X[0];
const ALT = 0.64;
const CINZA = 242; // 5% de densidade
const PT = 2.54 / 72; // 1 ponto em cm
const largura = (col: number, span = 1) => (X[col + span] ?? X_FIM) - X[col] - 0.06;

/** PDF do DANFSe (bytes) */
export async function gerarDanfse(xml: string, opcoes: OpcoesDanfse): Promise<Uint8Array> {
  const docXml = new DOMParser().parseFromString(xml, 'text/xml');
  const inf = docXml.getElementsByTagName('infNFSe').item(0) as Element | null;
  if (!inf) throw new Error('XML sem infNFSe');
  const dps = no(inf, 'DPS/infDPS');
  const vNfse = no(inf, 'valores');
  const emit = no(inf, 'emit');
  const prestEl = no(dps, 'prest');
  const regTrib = no(prestEl, 'regTrib');
  const serv = no(dps, 'serv');
  const vDps = no(dps, 'valores');
  const tribMun = no(vDps, 'trib/tribMun');
  const tribFed = no(vDps, 'trib/tribFed');
  const pisCofins = no(tribFed, 'piscofins');
  const ibsInf = no(inf, 'IBSCBS');
  const ibsDps = no(dps, 'IBSCBS');

  const chave = (inf.getAttribute('Id') ?? '').replace(/^NFS/, '');
  const tpAmb = tx(dps, 'tpAmb');
  const cTribNac = tx(serv, 'cServ/cTribNac');
  const prest = pessoa(prestEl, emit)!;
  const toma = no(dps, 'toma') ? pessoa(no(dps, 'toma')) : null;
  const destEl = desc(ibsDps, 'dest');
  const dest = destEl ? pessoa(destEl) : null;
  const interm = no(dps, 'interm') ? pessoa(no(dps, 'interm')) : null;
  const indDest = tx(dps, 'indDest') || tx(ibsDps, 'indDest');

  const codigos = [prest.cMun, toma?.cMun, dest?.cMun, interm?.cMun, tx(serv, 'locPrest/cLocPrestacao'), tx(inf, 'cLocIncid'), txDesc(ibsInf, 'cLocalidadeIncid')]
    .filter((c): c is string => !!c && /^\d{7}$/.test(c))
    .map(Number);
  const municipios = await opcoes.buscarMunicipios([...new Set(codigos)]);
  const mun = (c: string) => (c ? municipios.get(Number(c)) : undefined);
  const munUf = (p: Pessoa) => {
    if (p.cidadeExt) return p.cidadeExt;
    const m = mun(p.cMun);
    if (m) return `${m.nome} / ${m.uf}`;
    // Prestador emitente: o XML traz o nome do município de emissão
    return p === prest && tx(inf, 'xLocEmi') ? `${tx(inf, 'xLocEmi')} / ${tx(emit, 'enderNac/UF')}` : '-';
  };
  const ibgeCep = (p: Pessoa) => (p.cidadeExt ? `- / ${p.cepExt || '-'}` : p.cMun || p.cep ? `${ou(fmtIbge(p.cMun))} / ${p.cep ? fmtCep(p.cep) : '-'}` : '-');

  const pdf = new jsPDF({ unit: 'cm', format: 'a4', orientation: 'portrait', compress: true });
  const fonte = (tamanho: number, negrito = false) => {
    pdf.setFont('helvetica', negrito ? 'bold' : 'normal');
    pdf.setFontSize(tamanho);
  };
  /** Corta com reticências o que não cabe na largura */
  const caber = (texto: string, w: number) => {
    if (pdf.getTextWidth(texto) <= w) return texto;
    let t = texto;
    while (t.length > 1 && pdf.getTextWidth(`${t}...`) > w) t = t.slice(0, -1);
    return `${t.trimEnd()}...`;
  };
  const linha = (y: number) => {
    pdf.setLineWidth(0.5 * PT);
    pdf.line(X[0], y, X_FIM, y);
  };
  const fundo = (x: number, y: number, w: number, h: number) => {
    pdf.setFillColor(CINZA, CINZA, CINZA);
    pdf.rect(x, y, w, h, 'F');
  };
  /** Campo: rótulo (6 pt negrito; 7 pt caixa alta na identificação) e o conteúdo (7 pt) */
  const campo = (col: number, y: number, rotulo: string, valor: string, o: { span?: number; caixaAlta?: boolean; cinza?: boolean; h?: number } = {}) => {
    const w = largura(col, o.span);
    if (o.cinza) fundo(X[col], y, w + 0.04, o.h ?? ALT);
    fonte(o.caixaAlta ? 7 : 6, true);
    pdf.text(caber(rotulo, w), X[col] + 0.05, y + 0.06, { baseline: 'top' });
    fonte(7);
    pdf.text(caber(valor || '-', w), X[col] + 0.05, y + (o.caixaAlta ? 0.33 : 0.3), { baseline: 'top' });
  };
  /** Título do bloco na 1ª coluna, com fundo cinza */
  const tituloBloco = (y: number, titulo: string, h = ALT) => {
    fundo(X[0], y, largura(0) + 0.04, h);
    fonte(7, true);
    pdf.text(titulo, X[0] + 0.05, y + 0.08, { baseline: 'top' });
  };
  /** Bloco suprimido: uma linha com o texto centralizado (notas 2, 3 e 4) */
  const aviso = (y: number, texto: string) => {
    linha(y);
    fonte(7);
    pdf.text(texto, X[0] + LARGURA / 2, y + 0.05, { baseline: 'top', align: 'center' });
    return y + 0.32;
  };

  // Borda da página (1 pt)
  pdf.setLineWidth(1 * PT);
  pdf.rect(0.2, 0.2, 20.6, 29.3);

  /* Cabeçalho (branco, como o DANFSe do Emissor Nacional) */
  pdf.addImage(`data:image/png;base64,${LOGO_NFSE_PNG}`, 'PNG', 0.49, 0.44, 4, 4 / LOGO_NFSE_PROPORCAO);
  const centro = 5.41 + 10.19 / 2;
  fonte(9, true);
  pdf.text('DANFSe v2.0', centro, tpAmb === '2' ? 0.36 : 0.5, { baseline: 'top', align: 'center' });
  pdf.text('Documento Auxiliar da NFS-e', centro, tpAmb === '2' ? 0.7 : 0.84, { baseline: 'top', align: 'center' });
  if (tpAmb === '2') {
    pdf.setTextColor(255, 0, 0);
    pdf.text('NFS-e SEM VALIDADE JURÍDICA', centro, 1.04, { baseline: 'top', align: 'center' });
    pdf.setTextColor(0, 0, 0);
  }
  // Município do emitente (não exibir quando o item do código de tributação nacional for 99)
  if (!cTribNac.startsWith('99')) {
    fonte(8);
    const ufEmit = tx(emit, 'enderNac/UF') || mun(prest.cMun)?.uf || '';
    pdf.text(caber(`Município: ${ou(tx(inf, 'xLocEmi'))}${ufEmit ? ` - ${ufEmit}` : ''}`, 5), X[3] + 0.05, 0.4, { baseline: 'top' });
  }
  fonte(6);
  pdf.text(`Ambiente Gerador: ${tx(inf, 'ambGer')}`, X[3] + 0.05, 0.82, { baseline: 'top' });
  pdf.text(`Tipo de Ambiente: ${tpAmb}`, X[3] + 0.05, 1.06, { baseline: 'top' });
  linha(1.47);

  /* Dados da NFS-e */
  const caixa = { caixaAlta: true };
  campo(0, 1.48, 'CHAVE DE ACESSO DA NFS-e', chave, { ...caixa, span: 3 });
  campo(0, 2.27, 'NÚMERO DA NFS-e', tx(inf, 'nNFSe'), caixa);
  campo(1, 2.27, 'COMPETÊNCIA DA NFS-e', fmtData(tx(dps, 'dCompet')), caixa);
  campo(2, 2.27, 'DATA E HORA DA EMISSÃO DA NFS-e', fmtDataHora(tx(inf, 'dhProc')), caixa);
  campo(0, 2.96, 'NÚMERO DA DPS', tx(dps, 'nDPS'), caixa);
  campo(1, 2.96, 'SÉRIE DA DPS', tx(dps, 'serie'), caixa);
  campo(2, 2.96, 'DATA E HORA DA EMISSÃO DA DPS', fmtDataHora(tx(dps, 'dhEmi')), caixa);
  campo(0, 3.65, 'EMITENTE DA NFS-e', TP_EMIT[tx(dps, 'tpEmit')] ?? '', { ...caixa, cinza: true, h: 0.67 });
  campo(1, 3.65, 'SITUAÇÃO DA NFS-e', C_STAT[tx(inf, 'cStat')] ?? tx(inf, 'cStat'), caixa);
  const fin = tx(dps, 'finNFSe') || tx(ibsDps, 'finNFSe');
  campo(2, 3.65, 'FINALIDADE', FIN_NFSE[fin] ?? fin, caixa);
  const qr = await QRCode.toDataURL(URL_CONSULTA + chave, { margin: 0, errorCorrectionLevel: 'M', width: 320 });
  pdf.addImage(qr, 'PNG', 17.48, 1.67, 1.6, 1.6);
  fonte(6);
  ['A autenticidade desta NFS-e pode ser verificada', 'pela leitura deste código QR ou pela consulta da', 'chave de acesso no portal nacional da NFS-e'].forEach((t, i) =>
    pdf.text(t, 15.8, 3.4 + i * 0.24, { baseline: 'top' }),
  );

  /* Pessoas */
  let y = 4.34;
  const blocoPessoa = (titulo: string, p: Pessoa, comIm = true) => {
    linha(y);
    tituloBloco(y, titulo);
    campo(1, y, 'CNPJ / CPF / NIF', p.documento);
    if (comIm) campo(2, y, 'Indicador Municipal (Inscrição)', p.im);
    campo(3, y, 'Telefone', p.fone ? fmtFone(p.fone) : '');
    y += ALT;
    campo(0, y, 'Nome / Nome Empresarial', p.nome, { span: 2 });
    campo(2, y, 'Município / Sigla UF', munUf(p));
    campo(3, y, 'Código IBGE / CEP', ibgeCep(p));
    y += ALT;
    campo(0, y, 'Endereço', p.endereco, { span: 2 });
    campo(2, y, 'E-mail', p.email, { span: 2 });
    y += ALT;
  };
  blocoPessoa('PRESTADOR / FORNECEDOR', prest);
  campo(0, y, 'Simples Nacional na Data de Competência', OP_SIMP[tx(regTrib, 'opSimpNac')] ?? '');
  campo(1, y, 'Regime de Apuração Tributária pelo SN', REG_AP_SN[tx(regTrib, 'regApTribSN')] ?? '', { span: 3 });
  y += ALT;
  if (toma) blocoPessoa('TOMADOR / ADQUIRENTE', toma);
  else y = aviso(y, 'TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');
  if (dest) blocoPessoa('DESTINATÁRIO DA OPERAÇÃO', dest, false);
  else if (toma && indDest === '0') y = aviso(y, 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO');
  else y = aviso(y, 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');
  if (interm) blocoPessoa('INTERMEDIÁRIO DA OPERAÇÃO', interm);
  else y = aviso(y, 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');

  /* Serviço prestado */
  linha(y);
  tituloBloco(y, 'SERVIÇO PRESTADO');
  campo(1, y, 'Código de Tributação Nacional/Municipal', `${ou(fmtTribNac(cTribNac))} / ${ou(tx(serv, 'cServ/cTribMun'))}`);
  campo(2, y, 'Código da NBS', fmtNbs(tx(serv, 'cServ/cNBS')));
  const ufPrest = mun(tx(serv, 'locPrest/cLocPrestacao'))?.uf;
  campo(3, y, 'Local da Prestação / Sigla UF / País', `${ou(tx(inf, 'xLocPrestacao'))} / ${ou(ufPrest ?? '')} / ${ou(tx(serv, 'locPrest/cPaisPrestacao'))}`);
  y += ALT;
  fonte(7);
  // Sem rótulo: a municipal, se houver, senão a nacional; reticências depois de 167 caracteres
  const descTribTudo = tx(inf, 'xTribMun') || tx(inf, 'xTribNac');
  const descTrib = descTribTudo.length > 167 ? `${descTribTudo.slice(0, 167).trimEnd()} ...` : descTribTudo;
  pdf.text(caber(descTrib || '-', LARGURA - 0.1), X[0] + 0.05, y + 0.06, { baseline: 'top' });
  y += 0.38;
  fonte(6, true);
  pdf.text('Descrição do Serviço', X[0] + 0.05, y + 0.04, { baseline: 'top' });
  fonte(7);
  let descServ = tx(serv, 'cServ/xDescServ');
  if (descServ.length > 1300) descServ = `${descServ.slice(0, 1297)}...`;
  const linhasServ = pdf.splitTextToSize(descServ || '-', LARGURA - 0.1) as string[];
  pdf.text(linhasServ, X[0] + 0.05, y + 0.28, { baseline: 'top', lineHeightFactor: 1.15 });
  y += Math.max(ALT, 0.32 + linhasServ.length * 0.285);

  /* Tributação municipal */
  const tribIssqn = tx(tribMun, 'tribISSQN');
  if (tribIssqn === '4') y = aviso(y, 'TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN');
  else {
    linha(y);
    tituloBloco(y, 'TRIBUTAÇÃO MUNICIPAL (ISSQN)');
    campo(1, y, 'Tipo de Tributação do ISSQN', TRIB_ISSQN[tribIssqn] ?? '');
    const ufIncid = mun(tx(inf, 'cLocIncid'))?.uf;
    campo(2, y, 'Município / Sigla UF / País de Incidência do ISSQN', `${ou(tx(inf, 'xLocIncid'))} / ${ou(ufIncid ?? '')} / ${ou(tx(tribMun, 'cPaisResult'))}`, { span: 2 });
    y += ALT;
    const regEsp = tx(regTrib, 'regEspTrib');
    const linha2 = [REG_ESP[regEsp] ?? '', TP_IMUNIDADE[tx(tribMun, 'tpImunidade')] ?? '', TP_SUSP[tx(tribMun, 'exigSusp/tpSusp')] ?? '', tx(tribMun, 'exigSusp/nProcesso')];
    if (linha2.some(Boolean)) {
      campo(0, y, 'Regime Especial de Tributação do ISSQN', linha2[0]);
      campo(1, y, 'Tipo de Imunidade do ISSQN', linha2[1]);
      campo(2, y, 'Suspensão da Exigibilidade do ISSQN', linha2[2]);
      campo(3, y, 'Número Processo Suspensão', linha2[3]);
      y += ALT;
    }
    const calcBm = tx(vNfse, 'vCalcBM') || tx(tribMun, 'BM/vRedBCBM');
    const dedRed = tx(vDps, 'vDedRed/vDR') || tx(vNfse, 'vCalcDR');
    const descIncond = tx(vDps, 'vDescCondIncond/vDescIncond');
    const linha3 = [TP_BM[tx(vNfse, 'tpBM')] ?? '', calcBm, dedRed, descIncond];
    if (linha3.some(Boolean)) {
      campo(0, y, 'Benefício Municipal', linha3[0]);
      campo(1, y, 'Cálculo do BM', moeda(calcBm));
      campo(2, y, 'Total Deduções/Reduções', moeda(dedRed));
      campo(3, y, 'Desconto Incondicionado', moeda(descIncond));
      y += ALT;
    }
    campo(0, y, 'BC ISSQN', moeda(tx(vNfse, 'vBC')));
    campo(1, y, 'Alíquota Aplicada', pct(tx(vNfse, 'pAliqAplic')));
    campo(2, y, 'Retenção do ISSQN', TP_RET_ISS[tx(tribMun, 'tpRetISSQN')] ?? '');
    campo(3, y, 'ISSQN Apurado', moeda(tx(vNfse, 'vISSQN')));
    y += ALT;
  }

  /* Tributação federal */
  linha(y);
  tituloBloco(y, 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)');
  const tpRetPc = tx(pisCofins, 'tpRetPisCofins');
  const vPis = tx(pisCofins, 'vPis');
  const vCofins = tx(pisCofins, 'vCofins');
  const vCsll = tx(tribFed, 'vRetCSLL');
  campo(1, y, 'IRRF', moeda(tx(tribFed, 'vRetIRRF')));
  campo(2, y, 'Contribuição Previdenciária - Retida', moeda(tx(tribFed, 'vRetCP')));
  const sociais = tpRetPc === '1' ? (vCsll || vPis || vCofins ? (num(vCsll) ?? 0) + (num(vPis) ?? 0) + (num(vCofins) ?? 0) : null) : num(vCsll);
  campo(3, y, 'Contribuições Sociais - Retidas', moeda(sociais));
  y += ALT;
  // Linha de PIS/COFINS só para competência até o fim de 2026 (nota 6)
  if (Number(tx(dps, 'dCompet').slice(0, 4)) <= 2026) {
    campo(0, y, 'PIS - Débito Apuração Própria', tpRetPc === '1' ? moeda(vPis || vCofins ? 0 : null) : moeda(vPis));
    campo(1, y, 'COFINS - Débito Apuração Própria', tpRetPc === '1' ? moeda(vPis || vCofins ? 0 : null) : moeda(vCofins));
    campo(2, y, 'Descrição Contrib. Sociais - Retidas', TP_RET_PISCOFINS[tpRetPc] ?? '', { span: 2 });
    y += ALT;
  }

  /* Tributação IBS/CBS */
  linha(y);
  tituloBloco(y, 'TRIBUTAÇÃO IBS/CBS');
  const gIbsCbs = desc(ibsDps, 'gIBSCBS');
  campo(1, y, 'CST / cClassTrib', `${ou(tx(gIbsCbs, 'CST'))} / ${ou(tx(gIbsCbs, 'cClassTrib'))}`);
  const cLocIbs = txDesc(ibsInf, 'cLocalidadeIncid');
  campo(
    2,
    y,
    'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF',
    `${ou(txDesc(ibsDps, 'cIndOp'))} / ${ou(cLocIbs)} / ${ou(txDesc(ibsInf, 'xLocalidadeIncid'))} / ${ou(mun(cLocIbs)?.uf ?? '')}`,
    { span: 2 },
  );
  y += ALT;
  const vIbs = no(ibsInf, 'valores');
  const exclusoes = [tx(vDps, 'vDescCondIncond/vDescIncond'), tx(vIbs, 'vCalcReeRepRes'), tx(vNfse, 'vISSQN'), vPis, vCofins].reduce((s, v) => s + (num(v) ?? 0), 0);
  campo(0, y, 'Exclusões e Reduções da Base de Cálculo', moeda(exclusoes));
  campo(1, y, 'Base de Cálculo Após Exclusões e Reduções', moeda(tx(vIbs, 'vBC')));
  const pctOu = (s: string) => (s ? pct(s) : '-');
  campo(2, y, 'Red. Alíquota IBS / Red. Alíquota CBS', `${pctOu(tx(vIbs, 'uf/pRedAliqUF'))} / ${pctOu(tx(vIbs, 'mun/pRedAliqMun'))} / ${pctOu(tx(vIbs, 'fed/pRedAliqCBS'))}`);
  campo(3, y, 'Alíquota - IBS UF / IBS Mun', `${pctOu(tx(vIbs, 'uf/pIBSUF'))} / ${pctOu(tx(vIbs, 'mun/pIBSMun'))}`);
  y += ALT;
  const tot = no(ibsInf, 'totCIBS');
  campo(0, y, 'Alíq. Efetiva Municipal - IBS', pct(tx(vIbs, 'mun/pAliqEfetMun')));
  campo(1, y, 'Valor Apurado Municipal - IBS', moeda(tx(tot, 'gIBS/gIBSMunTot/vIBSMun')));
  campo(2, y, 'Alíq. Efetiva Estadual - IBS', pct(tx(vIbs, 'uf/pAliqEfetUF')));
  campo(3, y, 'Valor Apurado Estadual - IBS', moeda(tx(tot, 'gIBS/gIBSUFTot/vIBSUF')));
  y += ALT;
  campo(0, y, 'Valor Total Apurado - IBS', moeda(tx(tot, 'gIBS/vIBSTot')));
  campo(1, y, 'Alíquota - CBS', pct(tx(vIbs, 'fed/pCBS')));
  campo(2, y, 'Alíquota Efetiva - CBS', pct(tx(vIbs, 'fed/pAliqEfetCBS')));
  campo(3, y, 'Valor Total Apurado - CBS', moeda(tx(tot, 'gCBS/vCBS')));
  y += ALT;

  /* Valor total */
  linha(y);
  tituloBloco(y, 'VALOR TOTAL DA NFS-e', 0.67);
  campo(1, y, 'VALOR DA OPERAÇÃO / SERVIÇO', moeda(tx(vDps, 'vServPrest/vServ')), caixa);
  campo(2, y, 'Desconto Incondicionado', moeda(tx(vDps, 'vDescCondIncond/vDescIncond')));
  campo(3, y, 'Desconto Condicionado', moeda(tx(vDps, 'vDescCondIncond/vDescCond')));
  y += 0.67;
  campo(0, y, 'Total das Retenções (ISSQN / Federais)', moeda(tx(vNfse, 'vTotalRet')));
  campo(1, y, 'VALOR LÍQUIDO DA NFS-e', moeda(tx(vNfse, 'vLiq')), caixa);
  campo(2, y, 'Total do IBS/CBS', moeda((num(tx(tot, 'gIBS/vIBSTot')) ?? 0) + (num(tx(tot, 'gCBS/vCBS')) ?? 0)));
  campo(3, y, 'VALOR LÍQUIDO DA NFS-e + IBS/CBS', moeda(num(tx(tot, 'vTotNF')) ?? 0), { ...caixa, cinza: true, h: 0.67 });
  y += 0.69;

  /* Informações complementares (até o canhoto) */
  const CANHOTO = 28.1;
  linha(y);
  fonte(7, true);
  pdf.text('INFORMAÇÕES COMPLEMENTARES', X[0] + 0.05, y + 0.08, { baseline: 'top' });
  y += 0.45;
  const infoCompl = no(serv, 'infoCompl');
  const itensPed = filhos(no(infoCompl, 'gItemPed'), 'xItemPed').map((e) => e.textContent?.trim() ?? '').filter(Boolean);
  const partes = [
    ['Inf. Cont.', tx(infoCompl, 'xInfComp')],
    ['NFS-e Subst.', tx(dps, 'subst/chSubstda')],
    ['Doc. Ref.', tx(infoCompl, 'docRef')],
    ['Cod. Obra', txDesc(dps, 'cObra')],
    ['Insc. Imob.', txDesc(dps, 'inscImobFisc')],
    ['Cod. Evt.', txDesc(dps, 'idAtvEvt')],
    ['Doc. Tec.', tx(infoCompl, 'idDocTec')],
    ['Núm. Ped.', tx(infoCompl, 'xPed')],
    ['Item Ped.', itensPed.join(', ')],
    ['Inf. A. T. Mun.', tx(inf, 'xOutInf')],
  ]
    .filter(([, v]) => v)
    .map(([r, v]) => `${r}: ${v}`);
  let texto = partes.join(' | ');
  if (texto.length > 1997) texto = `${texto.slice(0, 1994)}...`;
  const totTrib = no(vDps, 'trib/totTrib');
  const vTot = no(totTrib, 'vTotTrib');
  const pTot = no(totTrib, 'pTotTrib');
  const aprox = (t: string) => (vTot ? moeda(tx(vTot, `vTotTrib${t}`)) : pTot ? pctOu(tx(pTot, `pTotTrib${t}`)) : '-');
  const totais = `Totais aproximados dos Tributos cfe. Lei n° 12.741/2012: Federais: ${aprox('Fed')}; Estaduais: ${aprox('Est')}; Municipais: ${aprox('Mun')};`;
  fonte(7);
  const linhasInf = [...(texto ? (pdf.splitTextToSize(texto, LARGURA - 0.1) as string[]) : []), '', totais];
  const cabem = Math.floor((CANHOTO - 0.1 - y) / 0.285);
  const visiveis = linhasInf.length > cabem ? [...linhasInf.slice(0, Math.max(0, cabem - 2)), '', totais] : linhasInf;
  pdf.text(visiveis, X[0] + 0.05, y, { baseline: 'top', lineHeightFactor: 1.15 });

  /* Canhoto */
  pdf.setLineWidth(0.5 * PT);
  pdf.rect(X[0], CANHOTO, LARGURA, 0.67);
  pdf.line(X[1], CANHOTO, X[1], CANHOTO + 0.67);
  pdf.line(X[2], CANHOTO, X[2], CANHOTO + 0.67);
  campo(0, CANHOTO, 'DATA CIENTIFICAÇÃO:', ' ');
  campo(1, CANHOTO, 'IDENTIFICAÇÃO E ASSINATURA', ' ');
  campo(2, CANHOTO, 'Nº NFS-e / CHAVE NFS-e', `${tx(inf, 'nNFSe')} / ${chave}`, { span: 2 });

  /* Marca d'água da nota cancelada (item 2.5.1): diagonal, 50 pt ou mais, cinza K35 */
  if (opcoes.cancelada) {
    const p = pdf as unknown as { GState: new (o: { opacity: number }) => unknown; setGState: (g: unknown) => void; saveGraphicsState: () => void; restoreGraphicsState: () => void };
    p.saveGraphicsState();
    p.setGState(new p.GState({ opacity: 0.6 }));
    fonte(96);
    pdf.setTextColor(166, 166, 166);
    const w = pdf.getTextWidth('CANCELADA');
    const a = Math.PI / 4;
    pdf.text('CANCELADA', 10.5 - (w / 2) * Math.cos(a), 14.3 + (w / 2) * Math.sin(a), { angle: 45, baseline: 'middle' });
    pdf.setTextColor(0, 0, 0);
    p.restoreGraphicsState();
  }

  return new Uint8Array(pdf.output('arraybuffer'));
}
