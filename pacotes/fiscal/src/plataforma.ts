/*
 * O que o núcleo fiscal pede do ambiente onde roda. O núcleo não importa nada do Node: a API e o PDV
 * instalado (Electron) usam a implementação de `@rinocode/fiscal/node`; o mobile, quando vier, terá a sua.
 */

/** Certificado A1 da empresa em PEM: chave privada e certificado (com a cadeia) */
export interface Pem {
  key: string;
  cert: string;
}

export interface RequisicaoHttp {
  url: string;
  metodo: 'GET' | 'POST';
  /** Autenticação mútua (mTLS) com o A1 da empresa */
  certificado: Pem;
  corpo?: string;
  cabecalhos?: Record<string, string>;
  /** Padrão: 60 s */
  tempoLimiteMs?: number;
}

export interface RespostaHttp {
  status: number;
  /** Corpo em UTF-8 */
  corpo: string;
  /** Content-Type */
  tipo: string;
}

/**
 * Faz a requisição e devolve a resposta, qualquer que seja o status. Falha de rede, tempo esgotado ou
 * conexão recusada viram `FalhaComunicacao` (não se sabe se o órgão recebeu).
 */
export type Transporte = (r: RequisicaoHttp) => Promise<RespostaHttp>;

export interface Cripto {
  /** SHA-1 do texto (UTF-8) em base64: DigestValue da XMLDSig */
  sha1Base64(texto: string): string;
  /** Assinatura RSA-SHA1 do texto (UTF-8) em base64: SignatureValue da XMLDSig */
  assinarRsaSha1Base64(texto: string, chavePem: string): string;
  /** SHA-1 do texto em hexadecimal (hash do QR Code da NFC-e) */
  sha1Hex(texto: string): string;
  /** Texto (UTF-8) compactado em GZip, em base64 */
  gzipBase64(texto: string): string;
  /** Inverso de gzipBase64 */
  gunzipBase64(b64: string): string;
}

export interface Plataforma {
  transporte: Transporte;
  cripto: Cripto;
}
