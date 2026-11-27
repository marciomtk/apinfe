import { UFS, type Ambiente, type EntradaNfce, type IbsCbsItem, type IcmsNfce, type ItemNfce, type MeioPagamento, type PagamentoNfce, type Pem, type PisCofinsNfce, type Uf } from '@rinocode/fiscal';
import { z } from 'zod';
import { pemDoCertificadoA1 } from '../../../core/certificado.js';
import { decifrar } from '../../../core/cifra.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { zTexto, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';

/*
 * Da NFC-e gravada (itens e pagamentos em `dados`) para a entrada do núcleo fiscal:
 *  - empresa (CNPJ, IE, endereço, regime → CRT), certificado A1 e configuração de NFC-e;
 *  - itens fiscais na hora da emissão: NCM, CEST, EAN (da variação, se houver), unidade e o grupo tributário do
 *    produto (CFOP, CSOSN/CST, PIS/COFINS); sem grupo, Simples/MEI vão com CSOSN 102, CFOP 5102 e PIS/COFINS 49
 *    (regime normal exige o grupo); valor aproximado dos tributos pelo IBPT da UF;
 *  - desconto e acréscimo da nota rateados pelos itens (o resto do arredondamento no maior item);
 *  - pagamentos pela forma (meio da NF-e da forma; sem meio, 99 com o nome);
 *  - IBS/CBS (regime normal): CST e reduções da cClassTrib do produto (tabela nacional); sem ela, CST 000 / 000001.
 * Tudo que impede a emissão vem junto numa mensagem só (o usuário corrige de uma vez).
 */

const centavos = (v: number) => Math.round(v * 100) / 100;
const zValor = z.coerce.number().min(0, 'Valor inválido').max(1e11).transform(centavos);

export const zItemNfce = z.object({
  produtoId: zUuid,
  gradeId: zUuid.nullish(),
  nome: z.string().trim().min(1, 'Informe o produto').max(300),
  quantidade: z.coerce.number().positive('Quantidade inválida').max(9_999_999),
  /** Preço unitário: até 3 casas (o PDV usa 3 na etiqueta de balança) */
  valor: z.coerce
    .number()
    .min(0, 'Valor inválido')
    .max(1e11)
    .transform((v) => Math.round(v * 1000) / 1000),
});

export const zPagamentoNfce = z.object({
  formaPagamentoId: zUuid.nullish(),
  nome: zTexto(120),
  valor: zValor,
});

export const zDadosNfce = z
  .object({
    itens: z.array(zItemNfce).max(990, 'A NFC-e aceita até 990 itens').default([]),
    desconto: zValor.default(0),
    acrescimo: zValor.default(0),
    pagamentos: z.array(zPagamentoNfce).max(100).default([]),
    observacao: z.string().trim().max(2000, 'Até 2.000 caracteres').default(''),
  })
  .strip();
export type DadosNfce = z.infer<typeof zDadosNfce>;

export const subtotalNfce = (d: DadosNfce) => centavos(d.itens.reduce((t, i) => t + centavos(i.quantidade * i.valor), 0));
export const totalNfce = (d: DadosNfce) => Math.max(0, centavos(subtotalNfce(d) - d.desconto + d.acrescimo));

/* ---------- Configuração ---------- */

export interface ConfigNfce {
  ambiente: 'homologacao' | 'producao';
  jaEmite: boolean;
  idCsc: string;
  serie: string;
  ultimoNumero: string;
  ultimoNumeroHomologacao: string;
}

export async function lerConfigNfce(trx: Trx) {
  const c = await trx.selectFrom('configuracaoNotas').select(['nfce', 'nfceCscCifrado']).executeTakeFirst();
  if (!c?.nfce) return null;
  const n = c.nfce as Partial<ConfigNfce>;
  const config: ConfigNfce = {
    ambiente: n.ambiente === 'producao' ? 'producao' : 'homologacao',
    jaEmite: !!n.jaEmite,
    idCsc: n.idCsc ?? '',
    serie: n.serie || '1',
    ultimoNumero: n.ultimoNumero || '0',
    ultimoNumeroHomologacao: n.ultimoNumeroHomologacao || '0',
  };
  return { config, cscCifrado: c.nfceCscCifrado };
}

export const ambienteNfce = (a: ConfigNfce['ambiente'] | undefined): Ambiente => (a === 'producao' ? 1 : 2);

/* ---------- Contexto da emissão ---------- */

export interface ContextoNfce {
  pem: Pem;
  config: ConfigNfce;
  ambiente: Ambiente;
  uf: Uf;
  csc?: { id: string; codigo: string };
  /** Simples Nacional / MEI: ICMS por CSOSN; regime normal e Simples com excesso de sublimite: por CST */
  usaCsosn: boolean;
  emitente: EntradaNfce['emitente'];
}

export async function contextoNfce(trx: Trx): Promise<ContextoNfce> {
  const lida = await lerConfigNfce(trx);
  if (!lida) throw requisicaoInvalida('Configure a emissão de NFC-e (Configurações → Notas fiscais → Nota fiscal de consumidor) antes de emitir');
  const c = await trx.selectFrom('certificadosDigitais').select(['pfxCifrado', 'senhaCifrada', 'validoAte']).executeTakeFirst();
  if (!c) throw requisicaoInvalida('Envie o certificado digital A1 da empresa (Configurações → Notas fiscais) para emitir NFC-e');
  if (c.validoAte.getTime() < Date.now()) throw requisicaoInvalida(`O certificado digital venceu em ${c.validoAte.toLocaleDateString('pt-BR')}. Envie um certificado válido.`);
  let pem: Pem;
  try {
    pem = pemDoCertificadoA1(Buffer.from(decifrar(c.pfxCifrado), 'base64'), decifrar(c.senhaCifrada));
  } catch {
    throw requisicaoInvalida('Não foi possível abrir o certificado digital. Envie o certificado de novo.');
  }
  const t = await trx
    .selectFrom('tenants')
    .select(['documento', 'nome', 'razaoSocial', 'inscricaoEstadual', 'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'cidadeIbge', 'uf', 'telefone', 'regime', 'optanteMei'])
    .executeTakeFirstOrThrow();
  const faltas: string[] = [];
  const cnpj = t.documento.replace(/\D/g, '');
  if (cnpj.length !== 14) faltas.push('o CNPJ da empresa');
  const ie = t.inscricaoEstadual.trim();
  if (!ie || /isento/i.test(ie)) faltas.push('a inscrição estadual (a NFC-e exige IE; "ISENTO" não é aceito pela SEFAZ)');
  if (!(UFS as readonly string[]).includes(t.uf)) faltas.push('a UF');
  if (!t.cidadeIbge) faltas.push('a cidade');
  if (!t.logradouro.trim() || !t.bairro.trim()) faltas.push('o endereço (rua e bairro)');
  if (t.cep.replace(/\D/g, '').length !== 8) faltas.push('o CEP');
  if (faltas.length) throw requisicaoInvalida(`Para emitir NFC-e, informe nos dados da empresa: ${faltas.join(', ')}.`);
  const crt = t.optanteMei ? 4 : t.regime === 'simples' ? 1 : t.regime === 'simples_excesso' ? 2 : 3;
  const csc = lida.config.idCsc && lida.cscCifrado ? { id: lida.config.idCsc, codigo: decifrar(lida.cscCifrado) } : undefined;
  return {
    pem,
    config: lida.config,
    ambiente: ambienteNfce(lida.config.ambiente),
    uf: t.uf as Uf,
    csc,
    usaCsosn: crt === 1 || crt === 4,
    emitente: {
      cnpj,
      ie,
      razaoSocial: t.razaoSocial.trim() || t.nome,
      nomeFantasia: t.nome,
      crt,
      endereco: {
        logradouro: t.logradouro,
        numero: t.numero,
        complemento: t.complemento,
        bairro: t.bairro,
        codigoMunicipio: String(t.cidadeIbge),
        municipio: t.cidade,
        uf: t.uf as Uf,
        cep: t.cep,
        fone: t.telefone,
      },
    },
  };
}

/* ---------- Itens fiscais ---------- */

const CSOSN_NFCE = ['101', '102', '103', '300', '400', '500', '900'];
const CST_ICMS_NFCE = ['00', '20', '40', '41', '50', '60'];
const CST_PIS_NT = ['04', '05', '06', '07', '08', '09'];

/** "Quilograma (KG)" → "KG"; sem parênteses, o próprio texto (até 6) */
export const siglaUnidade = (u: string) => (u.match(/\(([^)]+)\)\s*$/)?.[1] ?? u).trim().toUpperCase().slice(0, 6) || 'UN';

function pisCofins(cst: string, aliquota: number): PisCofinsNfce | null {
  if (cst === '01' || cst === '02') return { cst, aliquota };
  if (CST_PIS_NT.includes(cst)) return { cst: cst as '04' };
  if (/^(4[9]|5[0-6]|6[0-7]|7[0-5]|98|99)$/.test(cst)) return { cst: cst as '49', aliquota };
  return null;
}

/** Rateio de um valor pelos itens, proporcional ao total de cada um (o resto do arredondamento no maior) */
function ratear(valor: number, bases: number[]) {
  const soma = bases.reduce((a, b) => a + b, 0);
  if (!valor || !soma) return bases.map(() => 0);
  const partes = bases.map((b) => centavos((valor * b) / soma));
  const resto = centavos(valor - partes.reduce((a, b) => a + b, 0));
  if (resto) {
    const maior = bases.indexOf(Math.max(...bases));
    partes[maior] = centavos(partes[maior] + resto);
  }
  return partes;
}

export async function itensFiscais(trx: Trx, d: DadosNfce, ctx: ContextoNfce) {
  const erros: string[] = [];
  const ids = [...new Set(d.itens.map((i) => i.produtoId))];
  const gradeIds = [...new Set(d.itens.map((i) => i.gradeId).filter((g): g is string => !!g))];
  const produtos = ids.length
    ? await trx.selectFrom('estoqueProdutos').select(['id', 'codigo', 'nome', 'ean', 'unidade', 'ncm', 'cest', 'cclasstrib', 'grupoTributarioId']).where('id', 'in', ids).execute()
    : [];
  const grades = gradeIds.length ? await trx.selectFrom('estoqueProdutoGrade').select(['id', 'codigo', 'ean']).where('id', 'in', gradeIds).execute() : [];
  const grupoIds = [...new Set(produtos.map((p) => p.grupoTributarioId).filter((g): g is string => !!g))];
  const grupos = grupoIds.length
    ? await trx
        .selectFrom('gruposTributarios')
        .select(['id', 'nome', 'cfopInterno', 'csosn', 'cstIcms', 'aliquotaIcms', 'reducaoIcms', 'aliquotaFcp', 'cstPis', 'aliquotaPis', 'cstCofins', 'aliquotaCofins'])
        .where('id', 'in', grupoIds)
        .execute()
    : [];
  const ncms = [...new Set(produtos.map((p) => p.ncm.replace(/\D/g, '')).filter((n) => n.length === 8))];
  const ibpt = ncms.length
    ? await trx
        .selectFrom('ibpt')
        .select(['codigo', 'nacionalFederal', 'estadual', 'municipal'])
        .where('uf', '=', ctx.uf)
        .where('tipo', '=', 0)
        .where('codigo', 'in', ncms)
        .execute()
        .catch(() => [])
    : [];
  const classes = [...new Set(produtos.map((p) => p.cclasstrib.replace(/\D/g, '')).filter((c) => c.length === 6))];
  const cclasstrib = classes.length
    ? await trx.selectFrom('cclasstrib').select(['codigo', 'cst', 'pRedIbs', 'pRedCbs', 'indNfce']).where('codigo', 'in', classes).execute()
    : [];
  const classePorCodigo = new Map(cclasstrib.map((c) => [c.codigo, c]));
  const porId = new Map(produtos.map((p) => [p.id, p]));
  const gradePorId = new Map(grades.map((g) => [g.id, g]));
  const grupoPorId = new Map(grupos.map((g) => [g.id, g]));
  const ibptPorNcm = new Map(ibpt.map((i) => [i.codigo, Number(i.nacionalFederal) + Number(i.estadual) + Number(i.municipal)]));

  const vProds = d.itens.map((i) => centavos(i.quantidade * i.valor));
  const descontos = ratear(d.desconto, vProds);
  const acrescimos = ratear(d.acrescimo, vProds);

  const itens: ItemNfce[] = [];
  d.itens.forEach((i, n) => {
    const p = porId.get(i.produtoId);
    if (!p) return erros.push(`o produto "${i.nome}" não existe mais`);
    const ncm = p.ncm.replace(/\D/g, '');
    if (ncm.length !== 8) erros.push(`"${p.nome}" está sem NCM (8 números)`);
    const g = p.grupoTributarioId ? grupoPorId.get(p.grupoTributarioId) : undefined;
    let icms: IcmsNfce | null = null;
    let cfop = '5102';
    let pis: PisCofinsNfce | null = { cst: '49' };
    let cofins: PisCofinsNfce | null = { cst: '49' };
    if (g) {
      cfop = g.cfopInterno.replace(/\D/g, '') || '5102';
      if (ctx.usaCsosn) {
        const csosn = g.csosn || '102';
        if (!CSOSN_NFCE.includes(csosn)) erros.push(`o grupo tributário "${g.nome}" usa o CSOSN ${csosn}, que a NFC-e não aceita`);
        else icms = csosn === '101' ? { csosn, pCredSN: 0 } : { csosn: csosn as '102' };
      } else if (!CST_ICMS_NFCE.includes(g.cstIcms)) erros.push(`o grupo tributário "${g.nome}" ${g.cstIcms ? `usa o CST de ICMS ${g.cstIcms}, ainda não aceito na NFC-e` : 'está sem o CST de ICMS'}`);
      else {
        const cst = g.cstIcms;
        const fcp = Number(g.aliquotaFcp) || undefined;
        icms =
          cst === '00'
            ? { cst, aliquota: Number(g.aliquotaIcms), fcp }
            : cst === '20'
              ? { cst, aliquota: Number(g.aliquotaIcms), reducaoBase: Number(g.reducaoIcms), fcp }
              : { cst: cst as '40' };
      }
      pis = g.cstPis ? pisCofins(g.cstPis, Number(g.aliquotaPis)) : ctx.usaCsosn ? { cst: '49' } : null;
      cofins = g.cstCofins ? pisCofins(g.cstCofins, Number(g.aliquotaCofins)) : ctx.usaCsosn ? { cst: '49' } : null;
      if (!pis || !cofins) erros.push(`o grupo tributário "${g.nome}" está sem o CST de PIS/COFINS (ou com um que não existe)`);
    } else if (ctx.usaCsosn) icms = { csosn: '102' };
    else erros.push(`"${p.nome}" está sem grupo tributário (no regime normal ele define o ICMS da nota)`);
    if (!/^5\d{3}$/.test(cfop)) erros.push(`o CFOP ${cfop} de "${p.nome}" não serve para NFC-e (só operação dentro do estado, 5xxx)`);
    if (!icms || !pis || !cofins) return;
    // IBS/CBS: a classificação do produto, só no regime normal (Simples e MEI não levam o grupo em 2026)
    let ibsCbs: IbsCbsItem | undefined;
    const classe = p.cclasstrib.replace(/\D/g, '');
    if (classe && ctx.emitente.crt === 3) {
      const c = classePorCodigo.get(classe);
      if (!c) erros.push(`a cClassTrib ${classe} de "${p.nome}" não existe na tabela nacional`);
      else if (!c.indNfce) erros.push(`a cClassTrib ${classe} de "${p.nome}" não é aceita em NFC-e`);
      else ibsCbs = { cst: c.cst, cClassTrib: classe, reducaoIbs: Number(c.pRedIbs), reducaoCbs: Number(c.pRedCbs) };
      if (ibsCbs && !['000', '200', '400', '410'].includes(ibsCbs.cst)) {
        erros.push(`a cClassTrib ${classe} de "${p.nome}" usa o CST de IBS/CBS ${ibsCbs.cst}, ainda não aceito na NFC-e`);
        ibsCbs = undefined;
      }
    }
    const grade = i.gradeId ? gradePorId.get(i.gradeId) : undefined;
    const base = centavos(vProds[n] - descontos[n] + acrescimos[n]);
    const aliquotaIbpt = ibptPorNcm.get(ncm);
    itens.push({
      codigo: grade ? `${p.codigo}.${grade.codigo}` : String(p.codigo),
      descricao: i.nome,
      gtin: (grade?.ean || p.ean) ?? '',
      ncm,
      cest: p.cest,
      cfop,
      unidade: siglaUnidade(p.unidade),
      quantidade: i.quantidade,
      valorUnitario: i.valor,
      desconto: descontos[n],
      outras: acrescimos[n],
      origem: 0,
      icms,
      pis,
      cofins,
      ...(aliquotaIbpt ? { totalTributos: centavos((base * aliquotaIbpt) / 100) } : {}),
      ...(ibsCbs && { ibsCbs }),
    });
  });
  return { itens, erros };
}

export async function pagamentosFiscais(trx: Trx, d: DadosNfce): Promise<PagamentoNfce[]> {
  const ids = [...new Set(d.pagamentos.map((p) => p.formaPagamentoId).filter((f): f is string => !!f))];
  const formas = ids.length ? await trx.selectFrom('formasPagamento').select(['id', 'nome', 'meioNfe']).where('id', 'in', ids).execute() : [];
  const porId = new Map(formas.map((f) => [f.id, f]));
  return d.pagamentos.map((p) => {
    const f = p.formaPagamentoId ? porId.get(p.formaPagamentoId) : undefined;
    const meio = (/^\d{2}$/.test(f?.meioNfe ?? '') ? f!.meioNfe : '99') as MeioPagamento;
    return { meio, valor: p.valor, descricao: f?.nome || p.nome || 'Outros' };
  });
}

/** Erros de emissão juntos: "Para emitir a NFC-e, corrija: a; b; c." */
export function conferirEmissao(d: DadosNfce, erros: string[]) {
  const total = totalNfce(d);
  const pago = centavos(d.pagamentos.reduce((t, p) => t + p.valor, 0));
  const lista = [...erros];
  if (!d.itens.length) lista.unshift('inclua pelo menos um produto');
  if (!d.pagamentos.length) lista.push('informe a forma de pagamento');
  else if (pago < total) lista.push(`os pagamentos (R$ ${pago.toFixed(2).replace('.', ',')}) não cobrem o total (R$ ${total.toFixed(2).replace('.', ',')})`);
  if (total <= 0 && d.itens.length) lista.push('o total da nota precisa ser maior que zero');
  if (lista.length) throw requisicaoInvalida(`Para emitir a NFC-e, corrija: ${lista.join('; ')}.`);
}
