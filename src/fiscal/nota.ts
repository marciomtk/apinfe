// Monta o objeto NFe (layout 4.00) aceito pelo nfewizard, para modelo 55 (NF-e) ou 65 (NFC-e).
import type { Env } from '../config.js';
import { dataHoraLocal } from '../util.js';

export type ItemInput = {
  codigo: string;
  descricao: string;
  ncm: string;
  cfop: number;
  unidade: string;
  quantidade: number;
  valorUnitario: number;
  gtin?: string;
  cest?: string;
};

export type DestinatarioInput = {
  cpfCnpj: string;
  nome: string;
  ie?: string;
  email?: string;
  endereco?: {
    logradouro: string;
    numero: string;
    bairro: string;
    codMunicipio: number;
    municipio: string;
    uf: string;
    cep: string;
    complemento?: string;
    fone?: string;
  };
};

export type PagamentoInput = {
  // 01 Dinheiro, 03 Cartão Crédito, 04 Cartão Débito, 17 PIX, 99 Outros...
  tPag: string;
  valor: number;
};

export type NotaInput = {
  modelo: 55 | 65;
  serie: number;
  numero: number;
  naturezaOperacao?: string;
  itens: ItemInput[];
  pagamentos: PagamentoInput[];
  destinatario?: DestinatarioInput;
  informacoesComplementares?: string;
};

const HOMOLOG_NFCE_ITEM = 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';
const HOMOLOG_NFE_DEST = 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

const dinheiro = (n: number) => n.toFixed(2);
const soDigitos = (s: string) => s.replace(/\D/g, '');

function validar(input: NotaInput, env: Env) {
  if (![55, 65].includes(input.modelo)) throw new ErroValidacao('modelo deve ser 55 ou 65');
  if (!input.itens?.length) throw new ErroValidacao('Informe ao menos 1 item');
  if (!input.pagamentos?.length) throw new ErroValidacao('Informe ao menos 1 pagamento');
  if (input.modelo === 55 && !input.destinatario) throw new ErroValidacao('NF-e exige destinatário');
  if (input.modelo === 65 && !env.cscToken) throw new ErroValidacao('CSC_TOKEN não configurado para NFC-e');
  for (const [i, item] of input.itens.entries()) {
    if (!(item.quantidade > 0) || !(item.valorUnitario > 0))
      throw new ErroValidacao(`Item ${i + 1}: quantidade e valorUnitario devem ser > 0`);
    if (!/^\d{8}$/.test(item.ncm)) throw new ErroValidacao(`Item ${i + 1}: NCM deve ter 8 dígitos`);
  }
}

export class ErroValidacao extends Error {}

function impostos(env: Env, vProd: number) {
  if (env.crt === 3) {
    const vICMS = (vProd * env.icmsAliquota) / 100;
    return {
      ICMS: {
        ICMS00: { orig: 0, CST: '00', modBC: 3, vBC: dinheiro(vProd), pICMS: env.icmsAliquota.toFixed(4), vICMS: dinheiro(vICMS) },
      },
      vBC: vProd,
      vICMS,
    };
  }
  // Simples Nacional: CSOSN 102 (sem permissão de crédito)
  return { ICMS: { ICMSSN102: { orig: 0, CSOSN: '102' } }, vBC: 0, vICMS: 0 };
}

function montarDestinatario(dest: DestinatarioInput, modelo: 55 | 65, env: Env) {
  const doc = soDigitos(dest.cpfCnpj);
  const ie = dest.ie ? soDigitos(dest.ie) : undefined;
  const e = dest.endereco;
  return {
    CNPJCPF: doc,
    xNome: env.ambiente === 2 && modelo === 55 ? HOMOLOG_NFE_DEST : dest.nome,
    ...(e && {
      enderDest: {
        xLgr: e.logradouro,
        nro: e.numero,
        ...(e.complemento && { xCpl: e.complemento }),
        xBairro: e.bairro,
        cMun: e.codMunicipio,
        xMun: e.municipio,
        UF: e.uf,
        CEP: soDigitos(e.cep),
        cPais: 1058,
        xPais: 'BRASIL',
        ...(e.fone && { fone: soDigitos(e.fone) }),
      },
    }),
    // 1 = contribuinte ICMS, 9 = não contribuinte (NFC-e só aceita 9)
    indIEDest: ie && modelo === 55 ? 1 : 9,
    ...(ie && modelo === 55 && { IE: ie }),
    ...(dest.email && { email: dest.email }),
  };
}

// CNPJ autorizado a baixar o XML (escritório de contabilidade). A BA exige o grupo na NF-e e,
// sem contador, orienta usar o CNPJ da própria SEFAZ-BA.
const CNPJ_SEFAZ_BA = '13937073000156';
function autXML(env: Env): string | undefined {
  return env.contadorCnpj ?? (env.uf === 'BA' ? CNPJ_SEFAZ_BA : undefined);
}

export function montarNota(input: NotaInput, env: Env) {
  validar(input, env);
  const { modelo } = input;

  let totalProd = 0;
  let totalBC = 0;
  let totalICMS = 0;

  const det = input.itens.map((item, i) => {
    const vProd = Math.round(item.quantidade * item.valorUnitario * 100) / 100;
    const imp = impostos(env, vProd);
    totalProd += vProd;
    totalBC += imp.vBC;
    totalICMS += imp.vICMS;
    const gtin = item.gtin || 'SEM GTIN';
    return {
      prod: {
        cProd: item.codigo,
        cEAN: gtin,
        xProd: env.ambiente === 2 && modelo === 65 && i === 0 ? HOMOLOG_NFCE_ITEM : item.descricao,
        NCM: item.ncm,
        ...(item.cest && { CEST: item.cest }),
        CFOP: item.cfop,
        uCom: item.unidade,
        qCom: item.quantidade,
        vUnCom: item.valorUnitario.toFixed(4),
        vProd: dinheiro(vProd),
        cEANTrib: gtin,
        uTrib: item.unidade,
        qTrib: item.quantidade,
        vUnTrib: item.valorUnitario.toFixed(4),
        indTot: 1,
      },
      imposto: {
        vTotTrib: '0.00',
        ICMS: imp.ICMS,
        PIS: { PISNT: { CST: '07' } },
        COFINS: { COFINSNT: { CST: '07' } },
      },
    };
  });

  const totalPago = input.pagamentos.reduce((s, p) => s + p.valor, 0);
  if (Math.round(totalPago * 100) < Math.round(totalProd * 100))
    throw new ErroValidacao(`Pagamentos (${dinheiro(totalPago)}) menores que o total da nota (${dinheiro(totalProd)})`);
  const troco = Math.round((totalPago - totalProd) * 100) / 100;

  const dest = input.destinatario ? montarDestinatario(input.destinatario, modelo, env) : undefined;
  // Consumidor final quando não há destinatário contribuinte de ICMS
  const indFinal = !dest || dest.indIEDest === 9 ? 1 : 0;

  return {
    indSinc: 1,
    idLote: Date.now() % 1e15,
    NFe: [
      {
        infNFe: {
          ide: {
            cUF: env.cUF,
            cNF: String(Math.floor(Math.random() * 1e8)).padStart(8, '0'),
            natOp: input.naturezaOperacao ?? 'VENDA',
            mod: modelo,
            serie: String(input.serie),
            nNF: String(input.numero),
            dhEmi: dataHoraLocal(),
            ...(modelo === 55 && { dhSaiEnt: dataHoraLocal() }),
            tpNF: 1,
            idDest: 1,
            cMunFG: env.codMunicipio,
            tpImp: modelo === 65 ? 4 : 1,
            tpEmis: 1,
            // Placeholder: a lib recalcula o DV, mas o XML segue a ordem das chaves e o schema exige cDV aqui
            cDV: 0,
            tpAmb: env.ambiente,
            finNFe: 1,
            indFinal,
            indPres: 1,
            indIntermed: 0,
            procEmi: 0,
            verProc: 'apinfe-0.1',
          },
          emit: {
            CNPJCPF: env.cnpj,
            xNome: env.razaoSocial,
            ...(env.nomeFantasia && { xFant: env.nomeFantasia }),
            enderEmit: {
              xLgr: env.logradouro,
              nro: env.numero,
              xBairro: env.bairro,
              cMun: env.codMunicipio,
              xMun: env.municipio,
              UF: env.uf,
              CEP: env.cep,
              cPais: 1058,
              xPais: 'BRASIL',
              ...(env.fone && { fone: env.fone }),
            },
            IE: env.ie,
            CRT: env.crt,
          },
          ...(dest && { dest }),
          ...(autXML(env) && { autXML: { CNPJ: autXML(env) } }),
          det,
          total: {
            ICMSTot: {
              vBC: dinheiro(totalBC),
              vICMS: dinheiro(totalICMS),
              vICMSDeson: '0.00',
              vFCP: '0.00',
              vBCST: '0.00',
              vST: '0.00',
              vFCPST: '0.00',
              vFCPSTRet: '0.00',
              vProd: dinheiro(totalProd),
              vFrete: '0.00',
              vSeg: '0.00',
              vDesc: '0.00',
              vII: '0.00',
              vIPI: '0.00',
              vIPIDevol: '0.00',
              vPIS: '0.00',
              vCOFINS: '0.00',
              vOutro: '0.00',
              vNF: dinheiro(totalProd),
              // Lei 12.741 — o DANFCe mostra "R$ NaN" se não vier no total
              vTotTrib: '0.00',
            },
          },
          transp: { modFrete: 9 },
          pag: {
            detPag: input.pagamentos.map((p) => ({ indPag: 0, tPag: p.tPag, vPag: dinheiro(p.valor) })),
            ...(troco > 0 && { vTroco: dinheiro(troco) }),
          },
          ...(input.informacoesComplementares && { infAdic: { infCpl: input.informacoesComplementares } }),
          ...(env.respTec && { infRespTec: env.respTec }),
        },
      },
    ],
  };
}
