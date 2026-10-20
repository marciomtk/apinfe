// Notas emitidas por terceiros contra o nosso CNPJ, via Distribuição DF-e do Ambiente Nacional (PRODUÇÃO).
// Fluxo: a distribuição entrega primeiro o resumo (resNFe); depois da Ciência da Operação (210210)
// passa a entregar o XML completo (procNFe).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type NFeWizard from 'nfewizard-io';
import { capturarRespostas } from '../patches.js';
import type { Env } from '../config.js';
import { dataHoraLocal, tagXml } from '../util.js';
import { emFila } from './fila.js';
import { ErroValidacao } from './nota.js';
import { ErroAguarde, ErroSefaz } from './erros.js';

// Sem documentos novos (137) ou fila esgotada (ultNSU = maxNSU), a SEFAZ exige 1 hora até a próxima consulta
const ESPERA_MS = 60 * 60 * 1000;
// Lotes de até 50 documentos; limita quantos buscar numa chamada para não segurar a fila
const MAX_LOTES = 10;
const CIENCIA_POR_LOTE = 20;
// Ciência registrada (135/136) ou já registrada antes (573 - duplicidade de evento)
const CIENCIA_OK = ['135', '136', '573'];

// proximaConsulta: espera de 1 h da busca por NSU após 137/fila esgotada.
// bloqueadoAte: após 656 (consumo indevido) nenhuma consulta, nem por chave, até passar 1 h.
// O limite de 20 consultas/hora é por CNPJ e soma todos os sistemas que usam o certificado (ex.: o ERP).
type Estado = { ultNSU: string; maxNSU?: string; proximaConsulta?: string; bloqueadoAte?: string };

export type NotaRecebida = {
  chave: string;
  situacao: 'resumo' | 'completa';
  cnpjEmitente?: string;
  nomeEmitente?: string;
  valor?: number;
  dataEmissao?: string;
  cancelada?: boolean;
  ciencia?: { cStat: string; xMotivo: string; data: string };
  eventos: string[];
};

type DocDistribuido = { nsu: string; schema: string; xml: string };
type RetornoDist = { cStat: string; xMotivo: string; ultNSU: string; maxNSU: string; docs: DocDistribuido[] };

export class Recebidas {
  private pasta = 'data/recebidas';
  private pastaEventos = path.join(this.pasta, 'eventos');
  private arqEstado = path.join(this.pasta, 'estado.json');
  private arqIndice = path.join(this.pasta, 'indice.json');

  // Sempre PRODUÇÃO: `nfe` precisa ser uma instância carregada com ambiente 1
  constructor(
    private env: Env,
    private nfe: NFeWizard,
  ) {
    fs.mkdirSync(this.pastaEventos, { recursive: true });
  }

  // Busca tudo que chegou desde o último NSU e (opcionalmente) manifesta ciência nos resumos novos
  sincronizar({ ciencia = true }: { ciencia?: boolean } = {}) {
    return emFila(async () => {
      const estado = lerJson<Estado>(this.arqEstado, { ultNSU: '0' });
      if (estado.proximaConsulta && Date.parse(estado.proximaConsulta) > Date.now()) {
        throw new ErroAguarde(
          `Sem documentos novos na última consulta; a SEFAZ só permite consultar de novo após ${estado.proximaConsulta}`,
          estado.proximaConsulta,
        );
      }

      const indice = lerJson<Record<string, NotaRecebida>>(this.arqIndice, {});
      let documentos = 0;
      let lotes = 0;
      while (lotes < MAX_LOTES) {
        const ret = await this.distribuir({ distNSU: { ultNSU: estado.ultNSU.padStart(15, '0') } }, estado);
        lotes++;
        if (ret.cStat === '138') {
          for (const doc of ret.docs) this.guardar(doc, indice);
          documentos += ret.docs.length;
        }
        estado.ultNSU = ret.ultNSU || estado.ultNSU;
        estado.maxNSU = ret.maxNSU || estado.maxNSU;
        // 137 = nenhum documento localizado; com ultNSU = maxNSU também não há mais nada
        const esgotou = ret.cStat === '137' || BigInt(estado.ultNSU) >= BigInt(estado.maxNSU ?? '0');
        if (esgotou) estado.proximaConsulta = new Date(Date.now() + ESPERA_MS).toISOString();
        salvarJson(this.arqEstado, estado);
        salvarJson(this.arqIndice, indice);
        if (esgotou) break;
      }

      let ciencias: { chave: string; cStat: string; xMotivo: string }[] = [];
      if (ciencia) {
        const pendentes = Object.values(indice)
          .filter((n) => n.situacao === 'resumo' && !n.ciencia && !n.cancelada)
          .map((n) => n.chave);
        ciencias = await this.manifestarCiencia(pendentes, indice);
      }

      return {
        documentos,
        lotes,
        ultNSU: estado.ultNSU,
        maxNSU: estado.maxNSU,
        // true = ainda há documentos na SEFAZ; chame de novo (não precisa esperar)
        pendente: !estado.proximaConsulta || Date.parse(estado.proximaConsulta) <= Date.now(),
        proximaConsulta: estado.proximaConsulta,
        ciencias,
      };
    });
  }

  // Baixa uma nota específica pela chave: consulta, manifesta ciência se só vier o resumo e consulta de novo
  baixar(chave: string) {
    return emFila(async () => {
      validarChave(chave);
      const indice = lerJson<Record<string, NotaRecebida>>(this.arqIndice, {});
      // consultarChave altera o índice: lido por função para o TS não fixar o tipo
      const completa = () => indice[chave]?.situacao === 'completa';
      if (completa()) return indice[chave];

      await this.consultarChave(chave, indice);
      if (completa()) return indice[chave];

      if (!indice[chave]?.ciencia) {
        const [r] = await this.manifestarCiencia([chave], indice);
        if (!CIENCIA_OK.includes(r.cStat)) throw new ErroSefaz(`Ciência da operação rejeitada: ${r.xMotivo}`, r.cStat);
        // A SEFAZ costuma levar alguns segundos para liberar o XML completo após a ciência
        await new Promise((ok) => setTimeout(ok, 5000));
        await this.consultarChave(chave, indice);
      }
      return indice[chave];
    });
  }

  listar() {
    const notas = Object.values(lerJson<Record<string, NotaRecebida>>(this.arqIndice, {}));
    notas.sort((a, b) => (b.dataEmissao ?? '').localeCompare(a.dataEmissao ?? ''));
    return { estado: lerJson<Estado>(this.arqEstado, { ultNSU: '0' }), notas };
  }

  private arquivoResumo(chave: string) {
    return path.join(this.pasta, `${chave}-resumo.xml`);
  }

  xml(chave: string): string {
    validarChave(chave);
    const arq = path.join(this.pasta, `${chave}.xml`);
    if (!fs.existsSync(arq)) {
      throw new ErroValidacao(
        fs.existsSync(this.arquivoResumo(chave))
          ? `Só o resumo de ${chave} foi recebido; manifeste a ciência (POST /dfe/baixar) e tente de novo`
          : `Nota ${chave} não recebida`,
      );
    }
    return fs.readFileSync(arq, 'utf8');
  }

  private async consultarChave(chave: string, indice: Record<string, NotaRecebida>) {
    const ret = await this.distribuir({ consChNFe: { chNFe: chave } });
    if (ret.cStat !== '138') throw new ErroSefaz(`Consulta da chave ${chave}: ${ret.xMotivo}`, ret.cStat);
    for (const doc of ret.docs) this.guardar(doc, indice);
    salvarJson(this.arqIndice, indice);
  }

  // Chama o NFeDistribuicaoDFe e lê o XML bruto da resposta (a lib perde o NSU de cada documento
  // e lança exceção em rejeições como 656 antes de devolver o retorno)
  private async distribuir(consulta: object, estado = lerJson<Estado>(this.arqEstado, { ultNSU: '0' })): Promise<RetornoDist> {
    if (estado.bloqueadoAte && Date.parse(estado.bloqueadoAte) > Date.now()) {
      throw new ErroAguarde(
        `SEFAZ bloqueou a distribuição por consumo indevido (656); aguarde até ${estado.bloqueadoAte} sem consultar`,
        estado.bloqueadoAte,
      );
    }
    const { erro, xmls } = await capturarRespostas(() =>
      this.nfe.NFE_DistribuicaoDFe({ cUFAutor: this.env.cUF, CNPJ: this.env.cnpj, ...consulta } as any),
    );
    const bruto = xmls.find((x) => x.includes('retDistDFeInt'));
    if (!bruto) throw erro ?? new Error('Distribuição DF-e sem resposta');

    const ret: RetornoDist = {
      cStat: tagXml(bruto, 'cStat') ?? '',
      xMotivo: tagXml(bruto, 'xMotivo') ?? '',
      ultNSU: tagXml(bruto, 'ultNSU') ?? '',
      maxNSU: tagXml(bruto, 'maxNSU') ?? '',
      docs: [...bruto.matchAll(/<docZip\b([^>]*)>([^<]+)<\/docZip>/g)].map(([, attrs, b64]) => ({
        nsu: attrs.match(/NSU="(\d+)"/)?.[1] ?? '',
        schema: attrs.match(/schema="([^"]+)"/)?.[1] ?? '',
        xml: zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'),
      })),
    };
    if (ret.cStat === '656') {
      // Consumo indevido: a SEFAZ bloqueia por 1 hora; consultar de novo antes renova o bloqueio
      estado.bloqueadoAte = new Date(Date.now() + ESPERA_MS).toISOString();
      salvarJson(this.arqEstado, estado);
      throw new ErroSefaz(`Distribuição DF-e: ${ret.xMotivo}`, ret.cStat);
    }
    if (!['137', '138'].includes(ret.cStat)) throw new ErroSefaz(`Distribuição DF-e: ${ret.xMotivo}`, ret.cStat);
    return ret;
  }

  private guardar(doc: DocDistribuido, indice: Record<string, NotaRecebida>) {
    const chave = tagXml(doc.xml, 'chNFe');
    if (!chave) return;
    const nota = (indice[chave] ??= { chave, situacao: 'resumo', eventos: [] });

    if (doc.schema.startsWith('resNFe') || doc.schema.startsWith('procNFe')) {
      const completa = doc.schema.startsWith('procNFe');
      fs.writeFileSync(completa ? path.join(this.pasta, `${chave}.xml`) : this.arquivoResumo(chave), doc.xml);
      // No procNFe o primeiro CNPJ/xNome é o do emitente (emit vem antes de dest)
      nota.cnpjEmitente = tagXml(doc.xml, 'CNPJ') ?? tagXml(doc.xml, 'CPF');
      nota.nomeEmitente = tagXml(doc.xml, 'xNome');
      nota.valor = Number(tagXml(doc.xml, 'vNF') ?? 0);
      nota.dataEmissao = tagXml(doc.xml, 'dhEmi');
      if (completa) nota.situacao = 'completa';
      // cSitNFe do resumo: 1 = autorizada, 3 = cancelada
      if (tagXml(doc.xml, 'cSitNFe') === '3') nota.cancelada = true;
    } else {
      const tpEvento = tagXml(doc.xml, 'tpEvento') ?? 'evento';
      fs.writeFileSync(path.join(this.pastaEventos, `${chave}-${tpEvento}-${doc.nsu}.xml`), doc.xml);
      if (!nota.eventos.includes(tpEvento)) nota.eventos.push(tpEvento);
      if (tpEvento === '110111') nota.cancelada = true;
    }
  }

  private async manifestarCiencia(chaves: string[], indice: Record<string, NotaRecebida>) {
    const resultados: { chave: string; cStat: string; xMotivo: string }[] = [];
    for (let i = 0; i < chaves.length; i += CIENCIA_POR_LOTE) {
      const lote = chaves.slice(i, i + CIENCIA_POR_LOTE);
      const { erro, xmls } = await capturarRespostas(() =>
        this.nfe.NFE_CienciaDaOperacao({
          idLote: Date.now() % 1e15,
          evento: lote.map((chNFe) => ({
            cOrgao: 91,
            tpAmb: 1,
            CNPJ: this.env.cnpj,
            chNFe,
            dhEvento: dataHoraLocal(),
            tpEvento: '210210' as const,
            nSeqEvento: 1,
            verEvento: '1.00',
            detEvento: { descEvento: 'Ciencia da Operacao' },
          })),
        }),
      );
      const bruto = xmls.find((x) => x.includes('retEnvEvento'));
      if (!bruto) throw erro ?? new Error('Ciência da operação sem resposta');

      // A lib lança exceção em 573 (duplicidade), então o resultado vem do XML de cada retEvento
      const porChave = new Map(
        [...bruto.matchAll(/<retEvento\b[\s\S]*?<\/retEvento>/g)].map(([r]) => [
          tagXml(r, 'chNFe'),
          { cStat: tagXml(r, 'cStat') ?? '', xMotivo: tagXml(r, 'xMotivo') ?? '' },
        ]),
      );
      for (const chave of lote) {
        // Sem retEvento por chave = lote inteiro rejeitado
        const r = porChave.get(chave) ?? { cStat: tagXml(bruto, 'cStat') ?? '', xMotivo: tagXml(bruto, 'xMotivo') ?? '' };
        resultados.push({ chave, ...r });
        if (CIENCIA_OK.includes(r.cStat) && indice[chave]) {
          indice[chave].ciencia = { ...r, data: new Date().toISOString() };
        }
      }
      salvarJson(this.arqIndice, indice);
    }
    return resultados;
  }
}

function validarChave(chave: string) {
  if (!/^\d{44}$/.test(chave)) throw new ErroValidacao('Chave deve ter 44 dígitos');
  if (chave.slice(20, 22) !== '55') throw new ErroValidacao('A distribuição DF-e só cobre NF-e (modelo 55)');
}


function lerJson<T>(arq: string, padrao: T): T {
  try {
    return JSON.parse(fs.readFileSync(arq, 'utf8'));
  } catch {
    return padrao;
  }
}

function salvarJson(arq: string, dados: unknown) {
  fs.writeFileSync(arq, JSON.stringify(dados, null, 2));
}
