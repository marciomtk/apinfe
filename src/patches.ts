// Correções de SOAPAction enviados errado pelo nfewizard (nfewizard-io 1.1.x / @nfewizard/nfce 1.0.6).
// Conferido contra os WSDLs oficiais da SEFAZ-BA e do SVRS em 01/10/2026.
// Aplicado no axios (usado pelas duas libs) para cobrir todos os serviços num lugar só.
import axios from 'axios';

const WSDL = 'http://www.portalfiscal.inf.br/nfe/wsdl';

function corrigirSoapAction(action: string, url: string): string {
  // Consulta protocolo: o namespace correto é NFeConsultaProtocolo4 (todas as UFs)
  action = action.replace(`${WSDL}/NFeConsulta4/nfeConsultaNF`, `${WSDL}/NFeConsultaProtocolo4/nfeConsultaNF`);
  // Eventos no SVRS: a operação é nfeRecepcaoEvento (sem "NF"); a SEFAZ-BA usa nfeRecepcaoEventoNF
  if (url.includes('svrs.rs.gov.br')) {
    action = action.replace(`${WSDL}/NFeRecepcaoEvento4/nfeRecepcaoEventoNF`, `${WSDL}/NFeRecepcaoEvento4/nfeRecepcaoEvento`);
  }
  return action;
}

// Respostas SOAP brutas recebidas enquanto `capturarRespostas` está ativo. O JSON que a lib
// devolve perde atributos (ex.: NSU de cada docZip) e, em rejeição, ela lança antes de devolver nada.
let respostas: string[] | undefined;

const request = (axios as any).Axios.prototype.request;
(axios as any).Axios.prototype.request = function (config: any, ...rest: any[]) {
  const headers = config?.headers;
  if (headers?.SOAPAction && config.url) headers.SOAPAction = corrigirSoapAction(headers.SOAPAction, config.url);
  const destino = respostas;
  return request.call(this, config, ...rest).then((r: any) => {
    if (destino && typeof r?.data === 'string') destino.push(r.data);
    return r;
  });
};

// Executa `fn` guardando o XML de cada resposta HTTP. Só é seguro com chamadas em série (fila do Emissor).
export async function capturarRespostas<T>(fn: () => Promise<T>): Promise<{ resultado?: T; erro?: Error; xmls: string[] }> {
  const xmls: string[] = [];
  respostas = xmls;
  try {
    return { resultado: await fn(), xmls };
  } catch (e) {
    return { erro: e as Error, xmls };
  } finally {
    respostas = undefined;
  }
}
