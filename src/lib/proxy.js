import { HttpsProxyAgent } from 'https-proxy-agent';

export function getTelegramProxyUrl() {
  return process.env.TELEGRAM_PROXY_URL || process.env.PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
}

export function telegramBotOptions(proxyUrl = getTelegramProxyUrl()) {
  return proxyUrl ? { telegram: { agent: new HttpsProxyAgent(proxyUrl) } } : {};
}
