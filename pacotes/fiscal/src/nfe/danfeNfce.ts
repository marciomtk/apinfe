import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';

/*
 * DANFE NFC-e (cupom, bobina de 80 mm) a partir do XML: a NFC-e autorizada (nfeProc) ou a emitida em contingência
 * (NFe sem protocolo). Divisões do Manual de Especificações Técnicas do DANFE NFC-e e QR Code (v6):
 *   I emitente · II título · III itens · IV totais e pagamentos · V consulta pela chave · VI consumidor ·
 *   VII número, série, emissão e protocolo (ou "EMITIDA EM CONTINGÊNCIA") · VIII QR Code · IX tributos e informações.
 * Homologação: "EMITIDA EM AMBIENTE DE HOMOLOGAÇÃO - SEM VALOR FISCAL". Cancelada: aviso no topo.
 * Só imprime o que está no XML.
 */

export interface OpcoesDanfeNfce {
  cancelada?: boolean;
  /** Largura da bobina em mm (padrão 80; 58 também funciona) */
  largura?: number;
}

const MEIOS: Record<string, string> = {
  '01': 'Dinheiro', '02': 'Cheque', '03': 'Cartão de Crédito', '04': 'Cartão de Débito', '05': 'Crédito Loja', '10': 'Vale Alimentação',
  '11': 'Vale Refeição', '12': 'Vale Presente', '13': 'Vale Combustível', '15': 'Boleto Bancário', '16': 'Depósito Bancário', '17': 'PIX',
  '18': 'Transferência bancária', '19': 'Programa de fidelidade', '20': 'PIX', '21': 'Crédito/Débito em loja', '22': 'Pagamento eletrônico não informado',
  '90': 'Sem pagamento', '91': 'Pagamento posterior', '99': 'Outros',
};

const des = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, nome: string) => des(xml.match(new RegExp(`<${nome}(?:\\s[^>]*)?>([^<]*)</${nome}>`))?.[1] ?? '');
const blocos = (xml: string, nome: string) => [...xml.matchAll(new RegExp(`<${nome}\\b[\\s\\S]*?</${nome}>`, 'g'))].map((m) => m[0]);
const bloco = (xml: string, nome: string) => blocos(xml, nome)[0] ?? '';

const brl = (v: string | number) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtd = (v: string) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
const dataHora = (iso: string) => {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}` : iso;
};
const cnpjFmt = (c: string) => (c.length === 14 ? c.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : c);
const cpfFmt = (c: string) => (c.length === 11 ? c.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : c);

type Op = (pdf: jsPDF) => void;

/** PDF do DANFE NFC-e (bytes) */
export async function gerarDanfeNfce(xml: string, opcoes: OpcoesDanfeNfce = {}): Promise<Uint8Array> {
  // A página tem a largura que a térmica imprime de fato (bobina de 80 mm → 72 mm; 58 mm → 48 mm), como a impressão
  // do caixa: com a página de 80 mm, o lado direito saía cortado na escala 100%
  const bobina = opcoes.largura ?? 80;
  const L = bobina === 80 ? 72 : bobina === 58 ? 48 : bobina - 8;
  const M = 1.5;
  const W = L - 2 * M;
  const MV = 3;
  const nfe = bloco(xml, 'NFe') || xml;
  const inf = bloco(nfe, 'infNFe');
  const ide = bloco(inf, 'ide');
  const emit = bloco(inf, 'emit');
  const ender = bloco(emit, 'enderEmit');
  const dest = bloco(inf, 'dest');
  const tot = bloco(inf, 'ICMSTot');
  const prot = bloco(xml, 'infProt');
  const chave = inf.match(/Id="NFe(\d{44})"/)?.[1] ?? '';
  const homologacao = tag(ide, 'tpAmb') === '2';
  const contingencia = tag(ide, 'tpEmis') === '9';
  const autorizada = ['100', '150'].includes(tag(prot, 'cStat'));
  const qr = tag(nfe, 'qrCode');
  const urlChave = tag(nfe, 'urlChave');

  // Duas passagens: mede a altura com um PDF de rascunho e depois desenha no tamanho certo
  const ops: Op[] = [];
  let y = MV;
  const medida = new jsPDF({ unit: 'mm', format: [L, 200] });
  // Mede na mesma fonte em que vai imprimir (o negrito é mais largo: medido em normal, a linha passava da borda)
  const linhas = (texto: string, tamanho: number, largura = W, negrito = false) => {
    medida.setFont('helvetica', negrito ? 'bold' : 'normal');
    medida.setFontSize(tamanho);
    return medida.splitTextToSize(texto, largura) as string[];
  };
  const texto = (t: string, o: { tamanho?: number; negrito?: boolean; alinhar?: 'left' | 'center' | 'right'; x?: number; largura?: number; cor?: [number, number, number] } = {}) => {
    const tamanho = o.tamanho ?? 7;
    const ls = linhas(t, tamanho, o.largura ?? W, o.negrito);
    const alt = tamanho * 0.42;
    const y0 = y;
    ops.push((pdf) => {
      pdf.setFont('helvetica', o.negrito ? 'bold' : 'normal');
      pdf.setFontSize(tamanho);
      pdf.setTextColor(...(o.cor ?? [0, 0, 0]));
      const x = o.x ?? (o.alinhar === 'center' ? L / 2 : o.alinhar === 'right' ? L - M : M);
      ls.forEach((l, i) => pdf.text(l, x, y0 + alt * (i + 1), { align: o.alinhar ?? 'left' }));
    });
    y += alt * ls.length + 0.8;
  };
  const colunas = (esq: string, dir: string, o: { tamanho?: number; negrito?: boolean } = {}) => {
    const tamanho = o.tamanho ?? 7;
    const alt = tamanho * 0.42;
    const y0 = y;
    ops.push((pdf) => {
      pdf.setFont('helvetica', o.negrito ? 'bold' : 'normal');
      pdf.setFontSize(tamanho);
      pdf.setTextColor(0, 0, 0);
      pdf.text(esq, M, y0 + alt);
      pdf.text(dir, L - M, y0 + alt, { align: 'right' });
    });
    y += alt + 0.8;
  };
  const fio = () => {
    const y0 = y + 0.6;
    ops.push((pdf) => {
      pdf.setLineDashPattern([0.6, 0.6], 0);
      pdf.setLineWidth(0.15);
      pdf.line(M, y0, L - M, y0);
      pdf.setLineDashPattern([], 0);
    });
    y += 1.8;
  };

  /* Cancelada / homologação: no topo */
  if (opcoes.cancelada) texto('NFC-e CANCELADA', { tamanho: 10, negrito: true, alinhar: 'center', cor: [200, 0, 0] });

  /* I — emitente */
  texto(tag(emit, 'xNome'), { tamanho: 8, negrito: true, alinhar: 'center' });
  texto(`CNPJ: ${cnpjFmt(tag(emit, 'CNPJ'))}${tag(emit, 'IE') ? `   IE: ${tag(emit, 'IE')}` : ''}`, { alinhar: 'center' });
  const endereco = [
    [tag(ender, 'xLgr'), tag(ender, 'nro')].filter(Boolean).join(', '),
    tag(ender, 'xCpl'),
    tag(ender, 'xBairro'),
    [tag(ender, 'xMun'), tag(ender, 'UF')].filter(Boolean).join(' - '),
  ]
    .filter(Boolean)
    .join(', ');
  texto(endereco, { tamanho: 6.5, alinhar: 'center' });
  fio();

  /* II — título */
  texto('Documento Auxiliar da Nota Fiscal de Consumidor Eletrônica', { tamanho: 6.5, negrito: true, alinhar: 'center' });
  if (homologacao) texto('EMITIDA EM AMBIENTE DE HOMOLOGAÇÃO - SEM VALOR FISCAL', { tamanho: 7, negrito: true, alinhar: 'center' });
  fio();

  /* III — itens */
  const xValor = L - M;
  const xUnit = L - M - 15;
  colunas('Código  Descrição', 'Qtde  UN  Vl Unit  Vl Total', { tamanho: 6, negrito: true });
  const dets = blocos(inf, 'det');
  for (const d of dets) {
    const p = bloco(d, 'prod');
    texto(`${tag(p, 'cProd')}  ${tag(p, 'xProd')}`, { tamanho: 6.5 });
    const y0 = y;
    const linhaValores = `${qtd(tag(p, 'qCom'))} ${tag(p, 'uCom')} x ${brl(tag(p, 'vUnCom'))}`;
    ops.push((pdf) => {
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(6.5);
      pdf.text(linhaValores, xUnit, y0 + 2.7, { align: 'right' });
      pdf.text(brl(tag(p, 'vProd')), xValor, y0 + 2.7, { align: 'right' });
    });
    y += 3.5;
    const vDesc = Number(tag(p, 'vDesc') || 0);
    if (vDesc) colunas('   desconto', `-${brl(vDesc)}`, { tamanho: 6 });
    const vOutro = Number(tag(p, 'vOutro') || 0);
    if (vOutro) colunas('   acréscimo', `+${brl(vOutro)}`, { tamanho: 6 });
  }
  fio();

  /* IV — totais e pagamentos */
  colunas('Qtde. total de itens', String(dets.length));
  colunas('Valor total R$', brl(tag(tot, 'vProd')));
  if (Number(tag(tot, 'vDesc'))) colunas('Descontos R$', brl(tag(tot, 'vDesc')));
  if (Number(tag(tot, 'vOutro'))) colunas('Acréscimos R$', brl(tag(tot, 'vOutro')));
  colunas('Valor a Pagar R$', brl(tag(tot, 'vNF')), { negrito: true, tamanho: 8 });
  colunas('FORMA PAGAMENTO', 'VALOR PAGO R$', { tamanho: 6, negrito: true });
  const pag = bloco(inf, 'pag');
  for (const dp of blocos(pag, 'detPag')) {
    const meio = tag(dp, 'tPag');
    colunas(meio === '99' && tag(dp, 'xPag') ? tag(dp, 'xPag') : (MEIOS[meio] ?? meio), brl(tag(dp, 'vPag')));
  }
  if (Number(tag(pag, 'vTroco'))) colunas('Troco R$', brl(tag(pag, 'vTroco')));
  fio();

  /* V — consulta pela chave */
  texto('Consulte pela Chave de Acesso em', { tamanho: 6.5, negrito: true, alinhar: 'center' });
  texto(urlChave, { tamanho: 6.5, alinhar: 'center' });
  texto(chave.replace(/(\d{4})(?=\d)/g, '$1 '), { tamanho: 6.5, alinhar: 'center' });
  fio();

  /* VI — consumidor */
  const cpf = tag(dest, 'CPF');
  const cnpjDest = tag(dest, 'CNPJ');
  const estrangeiro = tag(dest, 'idEstrangeiro');
  if (cpf || cnpjDest || estrangeiro) {
    texto(`CONSUMIDOR - ${cpf ? `CPF ${cpfFmt(cpf)}` : cnpjDest ? `CNPJ ${cnpjFmt(cnpjDest)}` : `Id. Estrangeiro ${estrangeiro}`}`, { tamanho: 6.5, negrito: true, alinhar: 'center' });
    if (tag(dest, 'xNome')) texto(tag(dest, 'xNome'), { tamanho: 6.5, alinhar: 'center' });
  } else texto('CONSUMIDOR NÃO IDENTIFICADO', { tamanho: 6.5, negrito: true, alinhar: 'center' });
  fio();

  /* VII — identificação, protocolo / contingência */
  texto(`NFC-e nº ${tag(ide, 'nNF').padStart(9, '0')}   Série ${tag(ide, 'serie').padStart(3, '0')}   ${dataHora(tag(ide, 'dhEmi'))}`, { tamanho: 6.5, negrito: true, alinhar: 'center' });
  if (contingencia) {
    texto('EMITIDA EM CONTINGÊNCIA', { tamanho: 7.5, negrito: true, alinhar: 'center' });
    if (!autorizada) texto('Pendente de autorização', { tamanho: 6.5, alinhar: 'center' });
  }
  if (autorizada) {
    texto(`Protocolo de Autorização: ${tag(prot, 'nProt')}`, { tamanho: 6.5, alinhar: 'center' });
    texto(`Data de Autorização: ${dataHora(tag(prot, 'dhRecbto'))}`, { tamanho: 6.5, alinhar: 'center' });
  }
  y += 1;

  /* VIII — QR Code */
  const lado = Math.min(32, W);
  const yQr = y;
  const imagem = qr ? await QRCode.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 0, width: 260 }) : '';
  if (imagem) ops.push((pdf) => pdf.addImage(imagem, 'PNG', (L - lado) / 2, yQr, lado, lado));
  y += lado + 2;
  fio();

  /* IX — tributos e informações */
  if (Number(tag(tot, 'vTotTrib'))) texto(`Tributos totais incidentes (Lei Federal 12.741/2012): R$ ${brl(tag(tot, 'vTotTrib'))}`, { tamanho: 6, alinhar: 'center' });
  const infCpl = tag(bloco(inf, 'infAdic'), 'infCpl');
  if (infCpl) texto(infCpl, { tamanho: 6, alinhar: 'center' });
  y += MV;

  const altura = Math.max(y, 60);
  const pdf = new jsPDF({ unit: 'mm', format: [L, altura], orientation: altura < L ? 'landscape' : 'portrait', compress: true });
  for (const op of ops) op(pdf);
  return new Uint8Array(pdf.output('arraybuffer'));
}
