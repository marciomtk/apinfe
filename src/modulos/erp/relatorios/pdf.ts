import { jsPDF } from 'jspdf';
import { autoTable, type CellHookData } from 'jspdf-autotable';
import type { Trx } from '../../../db/contexto.js';
import { relatorioComissoes } from '../ordensServico/comissoes.js';
import { ESTRUTURA_DRE, SEM_CENTRO, fatosDre, mesesEntre, rotuloMes, somaDre, type FatoDre } from './dre.js';

/*
 * Relatórios que o agendador sabe gerar no servidor (PDF A4 no padrão de impressão do ERP: cabeçalho com a
 * empresa e o período; rodapé com o usuário, "Rinocode ERP" e a data/hora em cada página).
 */

export interface RelatorioAgendavel {
  chave: string;
  nome: string;
  /** Tipos de período que o relatório aceita (o 1º é o padrão) */
  tiposPeriodo: { chave: string; nome: string }[];
  /** Só o administrador pode agendar (o relatório é restrito na tela) */
  soAdministrador?: boolean;
}

export const RELATORIOS_AGENDAVEIS: RelatorioAgendavel[] = [
  { chave: 'dre-analise', nome: 'DRE com análise vertical e horizontal', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'dre-gerencial', nome: 'DRE Gerencial', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'dre-centros', nome: 'DRE por centros de custo', tiposPeriodo: [{ chave: 'competencia', nome: 'Competência' }] },
  { chave: 'comissoes', nome: 'Comissões por usuário', tiposPeriodo: [{ chave: 'conclusao', nome: 'Conclusão da OS' }], soAdministrador: true },
];
export const relatorioAgendavel = (chave: string) => RELATORIOS_AGENDAVEIS.find((r) => r.chave === chave);

/** CNPJ/CPF com máscara (só dígitos na base) */
const mascaraDocumento = (d: string) =>
  d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const brl = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (n: number) => `${brl(n * 100)}%`;
const dataBr = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const agoraBr = () => {
  const d = new Date(Date.now() - 3 * 3_600_000).toISOString();
  return `${dataBr(d)} ${d.slice(11, 16)}`;
};

interface Contexto {
  empresa: string;
  documento: string;
  usuario: string;
  de: string;
  ate: string;
}

function novoDoc(paisagem: boolean) {
  return new jsPDF({ unit: 'pt', format: 'a4', orientation: paisagem ? 'landscape' : 'portrait' });
}

const M = 28;

function cabecalho(doc: jsPDF, titulo: string, c: Contexto) {
  const L = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor('#222222');
  doc.text(titulo, M, 34);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor('#555555');
  doc.text(`Período: ${dataBr(c.de)} a ${dataBr(c.ate)}`, M, 48);
  doc.text(c.empresa, L - M, 34, { align: 'right' });
  if (c.documento) doc.text(mascaraDocumento(c.documento), L - M, 48, { align: 'right' });
  doc.setDrawColor('#222222');
  doc.setLineWidth(0.8);
  doc.line(M, 56, L - M, 56);
  return 66;
}

/** Rodapé padrão em todas as páginas */
function rodape(doc: jsPDF, c: Contexto) {
  const L = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const quando = agoraBr();
  for (let p = 1; p <= doc.getNumberOfPages(); p++) {
    doc.setPage(p);
    doc.setFontSize(7);
    doc.setTextColor('#555555');
    doc.setFont('helvetica', 'normal');
    doc.text(`Usuário: ${c.usuario}`, M, H - 12);
    doc.text(quando, L - M, H - 12, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text('Rinocode ERP', L / 2, H - 12, { align: 'center' });
  }
}

const estiloTabela = {
  theme: 'grid' as const,
  styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 3, lineColor: '#dddddd', lineWidth: 0.5, textColor: '#222222' },
  headStyles: { fillColor: '#eef1f5', textColor: '#222222', fontStyle: 'bold' as const },
  margin: { left: M, right: M, bottom: 30 },
};

/* ---------------- DRE ---------------- */

type ModoDre = 'analise' | 'gerencial' | 'centros';

function pdfDre(doc: jsPDF, modo: ModoDre, titulo: string, fatos: FatoDre[], c: Contexto) {
  const y = cabecalho(doc, titulo, c);
  const meses = mesesEntre(c.de, c.ate);
  const noMes = (m: string) => (f: FatoDre) => f.mes === m;
  const centros = [...new Set(fatos.map((f) => f.centro))].sort((a, b) => (a === SEM_CENTRO ? 1 : b === SEM_CENTRO ? -1 : a.localeCompare(b, 'pt-BR')));
  const colCentros = centros.length ? centros : [SEM_CENTRO];
  const receitaBruta = (m: string) => somaDre(fatos, '01T', noMes(m));

  const celulas = (codigo: string, pred: (f: FatoDre) => boolean): string[] => {
    const s = (p: (f: FatoDre) => boolean) => somaDre(fatos, codigo, (f) => p(f) && pred(f));
    if (modo === 'centros') return [...colCentros.map((ct) => brl(s((f) => f.centro === ct))), brl(s(() => true))];
    const porMes = meses.flatMap((m, i) => {
      const v = s(noMes(m));
      if (modo !== 'analise') return [brl(v)];
      const rb = receitaBruta(m);
      const antes = i > 0 ? s(noMes(meses[i - 1])) : 0;
      return [brl(v), pct(rb ? v / rb : 0), pct(i > 0 && antes ? (v - antes) / Math.abs(antes) : 0)];
    });
    // Mais de um mês: coluna com o total do período
    return meses.length > 1 && modo === 'gerencial' ? [...porMes, brl(s(() => true))] : porMes;
  };

  const cab =
    modo === 'centros'
      ? ['', ...colCentros, 'Total']
      : ['', ...meses.flatMap((m) => (modo === 'analise' ? [`${rotuloMes(m)} Valor`, 'AV %', 'AH %'] : [rotuloMes(m)])), ...(meses.length > 1 && modo === 'gerencial' ? ['Total'] : [])];

  type Linha = { rotulo: string; tipo: 'grupo' | 'sub' | 'folha' | 'total'; valores: string[] };
  const linhas: Linha[] = [];
  for (const l of ESTRUTURA_DRE) {
    linhas.push({ rotulo: l.nome, tipo: l.total ? 'total' : 'grupo', valores: celulas(l.codigo, () => true) });
    if (l.total) continue;
    for (const s of l.subgrupos ?? []) {
      linhas.push({ rotulo: `   ${s.nome}`, tipo: 'sub', valores: celulas(s.codigo, () => true) });
      if (modo === 'centros') {
        for (const m of meses) linhas.push({ rotulo: `      ${rotuloMes(m)}`, tipo: 'folha', valores: celulas(s.codigo, noMes(m)) });
      } else {
        const cats = [...new Set(fatos.filter((f) => f.linha === s.codigo).map((f) => f.categoria))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
        for (const cat of cats) linhas.push({ rotulo: `      ${cat}`, tipo: 'folha', valores: celulas(s.codigo, (f) => f.categoria === cat) });
      }
    }
  }

  autoTable(doc, {
    ...estiloTabela,
    startY: y,
    head: [cab],
    body: linhas.map((l) => [l.rotulo, ...l.valores]),
    columnStyles: { 0: { cellWidth: 'auto', minCellWidth: 150 } },
    didParseCell: (h: CellHookData) => {
      // Colunas de valor alinhadas à direita (cabeçalho também)
      if (h.section === 'head' && h.column.index > 0) h.cell.styles.halign = 'right';
      if (h.section !== 'body') return;
      const l = linhas[h.row.index];
      if (h.column.index > 0) h.cell.styles.halign = 'right';
      if (l.tipo === 'total') {
        h.cell.styles.fontStyle = 'bold';
        h.cell.styles.fillColor = '#e9ecef';
      } else if (l.tipo === 'grupo') h.cell.styles.fontStyle = 'bold';
      else if (l.tipo === 'folha') h.cell.styles.textColor = '#555555';
    },
  });
}

/* ---------------- Comissões ---------------- */

async function pdfComissoes(doc: jsPDF, trx: Trx, c: Contexto) {
  let y = cabecalho(doc, 'Comissões por usuário', c);
  const dados = await relatorioComissoes(trx, { de: c.de, ate: c.ate });
  const total = dados.reduce((t, u) => t + u.comissaoServicos + u.comissaoProdutos, 0);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor('#222222');
  doc.text(`Total de comissões no período: R$ ${brl(total)}`, M, y + 4);
  y += 16;
  if (!dados.length) {
    doc.setFont('helvetica', 'normal');
    doc.text('Nenhuma comissão em ordens de serviço concluídas no período.', M, y + 6);
    return;
  }
  for (const u of dados) {
    autoTable(doc, {
      ...estiloTabela,
      startY: y,
      head: [[{ content: `${u.nome} — Comissão: R$ ${brl(u.comissaoServicos + u.comissaoProdutos)}  (serviços R$ ${brl(u.comissaoServicos)} · produtos R$ ${brl(u.comissaoProdutos)})`, colSpan: 8 }], ['OS', 'Data', 'Cliente', 'Tipo', 'Item', 'Base (R$)', '%', 'Comissão (R$)']],
      body: u.itens.map((i) => [String(i.osNumero), dataBr(i.data), i.cliente, i.tipo === 'servico' ? 'Serviço' : 'Produto', i.descricao || 'Produto', brl(i.base), `${brl(i.percentual)}%${i.metaAtingida ? ' (meta)' : ''}`, brl(i.comissao)]),
      columnStyles: { 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
    });
    y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 14;
  }
}

/** Gera o PDF do relatório no intervalo (de/ate) */
export async function gerarRelatorioPdf(trx: Trx, chave: string, c: Contexto): Promise<Buffer> {
  const rel = relatorioAgendavel(chave);
  if (!rel) throw new Error(`Relatório desconhecido: ${chave}`);
  const modo = chave.startsWith('dre-') ? (chave.slice(4) as ModoDre) : null;
  // DRE com muitas colunas (análise ou vários meses/centros) sai em paisagem
  const doc = novoDoc(!!modo);
  if (modo) pdfDre(doc, modo, rel.nome, await fatosDre(trx, c.de, c.ate), c);
  else await pdfComissoes(doc, trx, c);
  rodape(doc, c);
  return Buffer.from(doc.output('arraybuffer'));
}
