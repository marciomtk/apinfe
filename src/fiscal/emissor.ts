// Serviço único de emissão: carrega os wizards uma vez e expõe emitir/cancelar/danfe/status.
import '../patches.js';
import fs from 'node:fs';
import path from 'node:path';
import NFeWizard from 'nfewizard-io';
import { NFCEWizard } from '@nfewizard/nfce';
import { NFE_GerarDanfe, NFCE_GerarDanfe } from '@nfewizard/danfe';
import { carregarEnv, wizardConfig, type Env } from '../config.js';
import { dataHoraLocal, tagXml } from '../util.js';
import { montarNota, ErroValidacao, type NotaInput } from './nota.js';
import { emFila } from './fila.js';
import { Recebidas } from './recebidas.js';

import { ErroSefaz, ErroAguarde } from './erros.js';

export { ErroValidacao, ErroSefaz, ErroAguarde };

const PASTA_NOTAS = 'data/notas';
const PASTA_DANFE = 'data/danfe';
// Sequência separada por ambiente: produção não continua a numeração de homologação
const arqNumeracao = (ambiente: 1 | 2) => (ambiente === 1 ? 'data/numeracao-producao.json' : 'data/numeracao.json');
const PASTA_INUTILIZACOES = 'data/inutilizacoes';

export type ResultadoEmissao = {
  chave: string;
  numero: number;
  serie: number;
  modelo: 55 | 65;
  cStat: string;
  xMotivo: string;
  protocolo?: string;
};

export const modeloDaChave = (chave: string) => (chave.slice(20, 22) === '65' ? 65 : 55);

export class Emissor {
  private constructor(
    readonly env: Env,
    private nfe: NFeWizard,
    private nfce: NFCEWizard,
    // Notas emitidas por terceiros contra o nosso CNPJ (Distribuição DF-e)
    readonly recebidas: Recebidas,
  ) {}

  static async criar(): Promise<Emissor> {
    const env = carregarEnv();
    const config = wizardConfig(env);
    const nfe = new NFeWizard();
    await nfe.NFE_LoadEnvironment({ config });
    const nfce = new NFCEWizard();
    await nfce.NFE_LoadEnvironment({ config });
    fs.mkdirSync(PASTA_NOTAS, { recursive: true });
    fs.mkdirSync(PASTA_DANFE, { recursive: true });
    // Distribuição DF-e é sempre em produção (homologação não tem notas reais de terceiros):
    // instância à parte, a de emissão continua em homologação
    const nfeDfe = new NFeWizard();
    await nfeDfe.NFE_LoadEnvironment({ config: wizardConfig(env, 1) });
    return new Emissor(env, nfe, nfce, new Recebidas(env, nfeDfe));
  }

  status() {
    return emFila(() => this.nfe.NFE_ConsultaStatusServico());
  }

  // Sem número informado, usa o próximo da sequência (modelo/série) em data/numeracao.json
  emitir(input: Omit<NotaInput, 'numero'> & { numero?: number }): Promise<ResultadoEmissao> {
    return emFila(async () => {
      const numeracao = lerNumeracao(this.env.ambiente);
      const seq = `${input.modelo}-${input.serie}`;
      const numero = input.numero ?? (numeracao[seq] ?? 0) + 1;
      const nota = montarNota({ ...input, numero }, this.env);

      const retorno = input.modelo === 65
        ? await this.nfce.NFCE_Autorizacao(nota)
        : await this.nfe.NFE_Autorizacao(nota as any);
      const r = Array.isArray(retorno) ? retorno[0] : retorno;
      const infProt = r?.protNFe?.infProt;
      const xml: string | undefined = r?.xml;
      const chave: string = infProt?.chNFe ?? tagXml(xml ?? '', 'chNFe') ?? '';

      // Rejeição não consome o número; autorizada (100), denegada (110/301/302),
      // número inutilizado (206) ou duplicidade (539) avançam a sequência
      if (['100', '110', '206', '301', '302', '539'].includes(String(infProt?.cStat)) && numero > (numeracao[seq] ?? 0)) {
        numeracao[seq] = numero;
        fs.writeFileSync(arqNumeracao(this.env.ambiente), JSON.stringify(numeracao, null, 2));
      }

      if (String(infProt?.cStat) !== '100' || !xml) {
        throw new ErroSefaz(`Nota não autorizada: ${infProt?.xMotivo ?? JSON.stringify(r).slice(0, 300)}`, infProt?.cStat);
      }
      fs.writeFileSync(arquivoXml(chave), xml);
      return {
        chave,
        numero,
        serie: input.serie,
        modelo: input.modelo,
        cStat: String(infProt.cStat),
        xMotivo: infProt.xMotivo,
        protocolo: infProt.nProt,
      };
    });
  }

  cancelar(chave: string, justificativa: string) {
    return emFila(async () => {
      if (justificativa.length < 15) throw new ErroValidacao('Justificativa precisa ter no mínimo 15 caracteres');
      const xml = this.xml(chave);
      const nProt = tagXml(xml, 'nProt');
      if (!nProt) throw new ErroValidacao(`Protocolo não encontrado no XML de ${chave}`);
      const modelo = modeloDaChave(chave);
      const evento = {
        idLote: Date.now() % 1e15,
        modelo: String(modelo) as '55' | '65',
        evento: [
          {
            tpAmb: this.env.ambiente,
            cOrgao: this.env.cUF,
            CNPJ: this.env.cnpj,
            chNFe: chave,
            dhEvento: dataHoraLocal(),
            tpEvento: '110111' as const,
            nSeqEvento: 1,
            verEvento: '1.00',
            detEvento: { descEvento: 'Cancelamento', nProt, xJust: justificativa },
          },
        ],
      };
      const retorno = modelo === 65
        ? await this.nfce.NFCE_Cancelamento(evento)
        : await this.nfe.NFE_Cancelamento(evento as any);
      const resultado = (retorno?.xMotivos ?? retorno)?.[0] ?? retorno;
      fs.writeFileSync(path.join(PASTA_NOTAS, `${chave}-cancelamento.json`), JSON.stringify(retorno, null, 2));
      if (String(resultado?.cStat) !== '135' && String(resultado?.cStat) !== '155') {
        throw new ErroSefaz(`Cancelamento rejeitado: ${resultado?.xMotivo ?? 'sem retorno'}`, resultado?.cStat);
      }
      return { chave, cStat: String(resultado.cStat), xMotivo: resultado.xMotivo };
    });
  }

  // Inutiliza uma faixa de números que não foi (e não será) usada — ex.: pulo na sequência.
  // Só para números nunca autorizados; nota autorizada se cancela, não se inutiliza.
  inutilizar(dados: { modelo: 55 | 65; serie: number; numeroInicial: number; numeroFinal?: number; justificativa: string }) {
    return emFila(async () => {
      const { modelo, serie, numeroInicial, justificativa } = dados;
      const numeroFinal = dados.numeroFinal ?? numeroInicial;
      if (![55, 65].includes(modelo)) throw new ErroValidacao('modelo deve ser 55 ou 65');
      if (!Number.isInteger(serie) || serie < 0 || serie > 999) throw new ErroValidacao('serie inválida');
      if (!Number.isInteger(numeroInicial) || numeroInicial < 1 || !Number.isInteger(numeroFinal) || numeroFinal < numeroInicial)
        throw new ErroValidacao('Faixa inválida: numeroInicial >= 1 e numeroFinal >= numeroInicial');
      if (!justificativa || justificativa.length < 15) throw new ErroValidacao('Justificativa precisa ter no mínimo 15 caracteres');

      const retorno = await this.nfe.NFE_Inutilizacao({
        cUF: this.env.cUF,
        CNPJ: this.env.cnpj,
        // A lib grava o ano no XML como recebido e o schema exige 2 dígitos
        ano: String(new Date().getFullYear()).slice(-2),
        mod: String(modelo),
        serie: String(serie),
        nNFIni: String(numeroInicial),
        nNFFin: String(numeroFinal),
        xJust: justificativa,
      });
      const inf = retorno?.infInut ?? retorno?.retInutNFe?.infInut ?? retorno;
      fs.mkdirSync(PASTA_INUTILIZACOES, { recursive: true });
      fs.writeFileSync(
        path.join(PASTA_INUTILIZACOES, `${modelo}-${serie}-${numeroInicial}-${numeroFinal}.json`),
        JSON.stringify(retorno, null, 2),
      );
      // 102 = Inutilização de número homologado
      if (String(inf?.cStat) !== '102') {
        throw new ErroSefaz(`Inutilização rejeitada: ${inf?.xMotivo ?? JSON.stringify(retorno).slice(0, 300)}`, inf?.cStat);
      }
      return { modelo, serie, numeroInicial, numeroFinal, cStat: String(inf.cStat), xMotivo: inf.xMotivo, protocolo: inf.nProt };
    });
  }

  xml(chave: string): string {
    if (!/^\d{44}$/.test(chave)) throw new ErroValidacao('Chave deve ter 44 dígitos');
    const arq = arquivoXml(chave);
    if (!fs.existsSync(arq)) throw new ErroValidacao(`Nota ${chave} não encontrada`);
    return fs.readFileSync(arq, 'utf8');
  }

  async danfe(chave: string): Promise<string> {
    const xml = this.xml(chave);
    const outputPath = path.join(PASTA_DANFE, `${chave}.pdf`);
    if (!fs.existsSync(outputPath)) {
      const gerar = modeloDaChave(chave) === 65 ? NFCE_GerarDanfe : NFE_GerarDanfe;
      const r = await gerar({ data: xml, chave, outputPath });
      if (!r?.success) throw new Error(`Falha ao gerar DANFE: ${r?.message}`);
      await aguardarArquivo(outputPath);
    }
    return outputPath;
  }
}

// A lib resolve a Promise antes de o pdfkit terminar de gravar o arquivo:
// espera ele existir e o tamanho parar de mudar.
async function aguardarArquivo(arquivo: string, timeoutMs = 10_000) {
  const inicio = Date.now();
  let tamanhoAnterior = -1;
  while (Date.now() - inicio < timeoutMs) {
    const tamanho = fs.existsSync(arquivo) ? fs.statSync(arquivo).size : -1;
    if (tamanho > 0 && tamanho === tamanhoAnterior) return;
    tamanhoAnterior = tamanho;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`DANFE não foi gravado em ${arquivo}`);
}

const arquivoXml = (chave: string) => path.join(PASTA_NOTAS, `${chave}.xml`);

function lerNumeracao(ambiente: 1 | 2): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(arqNumeracao(ambiente), 'utf8'));
  } catch {
    return {};
  }
}
