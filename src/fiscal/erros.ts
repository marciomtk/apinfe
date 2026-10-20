export class ErroSefaz extends Error {
  constructor(message: string, public cStat?: string) {
    super(message);
  }
}

// A SEFAZ bloqueia o CNPJ (656 - consumo indevido) se a consulta for repetida antes da hora
export class ErroAguarde extends Error {
  constructor(message: string, public proximaConsulta: string) {
    super(message);
  }
}
