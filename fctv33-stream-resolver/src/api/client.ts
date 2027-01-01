import { rot47 } from "../crypto/rot47.js";
import { requestHashPrefix, sortRequestParams, type RequestParams } from "../crypto/request-hash.js";
import { PATH, SIGNATURE, SIGNATURE_CODES, USER_AGENT } from "../config/site.js";
import { loadSiteBootstrap } from "./bootstrap.js";
import {
  parseApiEnvelope,
  parseLiveMatchList,
  parseMatchDetail,
  parseSignatureEntries,
  parseStreamDetail,
  parseUserGeo,
  type LiveMatch,
  type StreamItem,
  type UserGeo,
} from "./protobuf.js";

type RequestContext = { referer: string; origin: string };

function headers(context: RequestContext): Record<string, string> {
  return {
    Referer: context.referer,
    Origin: context.origin,
    Accept: "application/json, text/plain, */*",
    "User-Agent": USER_AGENT,
  };
}

export class ApiClient {
  private signatureKeys = new Map<number, string>();
  private signatureCacheKey = "";
  private siteConfig: Record<string, string> | null = null;
  private dataApiBaseUrl: string | null = null;
  private digit: string | null = null;
  private context: RequestContext | null = null;
  private playerReferer: string | null = null;

  private async bootstrap(): Promise<void> {
    if (this.dataApiBaseUrl && this.digit && this.context) return;
    const site = await loadSiteBootstrap();
    this.dataApiBaseUrl = site.dataApiBaseUrl.replace(/\/$/, "");
    this.digit = site.digit;
    this.context = { referer: `${site.entryOrigin}/`, origin: site.entryOrigin };
  }

  private baseUrl(): string {
    if (!this.dataApiBaseUrl) throw new Error("data api base url not set");
    return this.dataApiBaseUrl;
  }

  private req(): RequestContext {
    if (!this.context) throw new Error("request context not set");
    return this.context;
  }

  private async loadSiteConfig(): Promise<Record<string, string>> {
    await this.bootstrap();
    if (this.siteConfig) return this.siteConfig;
    const response = await fetch(`${this.baseUrl()}${PATH.params}`, { headers: headers(this.req()) });
    this.siteConfig = JSON.parse(rot47(await response.text())) as Record<string, string>;
    return this.siteConfig;
  }

  async resolvePlayerReferer(): Promise<string> {
    if (this.playerReferer) return this.playerReferer;
    const config = await this.loadSiteConfig();
    const webClients = JSON.parse(config["common:web:client"] ?? "{}") as Record<
      string,
      { iframePlayerDomains?: string[] }
    >;
    for (const client of Object.values(webClients)) {
      const host = client.iframePlayerDomains?.[0];
      if (host) {
        this.playerReferer = `https://${host.replace(/^https?:\/\//, "").replace(/\/$/, "")}/`;
        return this.playerReferer;
      }
    }
    const domains = JSON.parse(config.g_player_domains ?? "{}") as Record<string, string[]>;
    await this.bootstrap();
    const fallback = domains[this.digit ?? ""]?.find((item) => /^https?:\/\//i.test(item));
    if (!fallback) throw new Error("player referer not found");
    this.playerReferer = `${new URL(fallback).origin}/`;
    return this.playerReferer;
  }

  async resolveCslConfig(): Promise<{
    salt: string;
    maxRetryTimes: number;
    minFetchTimeout: number;
  }> {
    const config = await this.loadSiteConfig();
    const raw = JSON.parse(config["common:cdnSmartLink"] ?? "{}") as {
      auth?: { salt?: string };
      maxRetryTimes?: number;
      minFetchTimeout?: number;
    };
    return {
      salt: raw.auth?.salt ?? "00",
      maxRetryTimes: raw.maxRetryTimes ?? 2,
      minFetchTimeout: raw.minFetchTimeout ?? 3.2,
    };
  }

  async fetchUserGeo(): Promise<UserGeo> {
    await this.bootstrap();
    return parseUserGeo(Buffer.from(await this.get(PATH.userInfo)));
  }

  private async loadSignatures(matchId: string | number, sportType: number): Promise<void> {
    await this.bootstrap();
    const cacheKey = `${matchId}:${sportType}`;
    if (this.signatureCacheKey === cacheKey && this.signatureKeys.size) return;
    const query = new URLSearchParams({
      stream: "true",
      sportType: String(sportType),
      matchId: String(matchId),
    });
    for (const code of SIGNATURE_CODES) query.append("code", String(code));
    const { message, payload } = parseApiEnvelope(
      Buffer.from(await this.get(`${PATH.signatures}?${query}`)),
    );
    if (message !== "Success") throw new Error(`signature bootstrap failed: ${message}`);
    this.signatureKeys = new Map(
      payload.flatMap((chunk) => parseSignatureEntries(chunk)).map((entry) => [entry.code, entry.value]),
    );
    this.signatureCacheKey = cacheKey;
  }

  async fetchLiveMatches(sportType: number): Promise<LiveMatch[]> {
    await this.loadSignatures(0, sportType);
    const params: RequestParams = { language: 0, sportType, stream: true };
    return parseLiveMatchList(Buffer.from(await this.signedGet(PATH.live, params, SIGNATURE.live)));
  }

  async fetchMatchDetail(matchId: string, sportType: number): Promise<{ stream: StreamItem[] }> {
    await this.loadSignatures(matchId, sportType);
    const params: RequestParams = { matchId, sportType, language: 0, stream: true };
    return parseMatchDetail(Buffer.from(await this.signedGet(PATH.matchDetail, params, SIGNATURE.detail)));
  }

  async fetchStreamDetail(input: {
    streamId: string;
    matchId: string;
    sportType: number;
    siteType: number;
    country?: string;
    continent?: string;
    digit?: string;
    withOriginal?: boolean;
  }): Promise<{ stream: StreamItem; sessionToken: string }> {
    await this.bootstrap();
    const digit = input.digit ?? this.digit ?? "";
    await this.loadSignatures(input.matchId, input.sportType);
    const signParams: RequestParams = {
      matchId: input.matchId,
      sportType: input.sportType,
      language: 0,
      stream: true,
    };
    const streamQuery: Record<string, string> = {
      matchId: input.matchId,
      sportType: String(input.sportType),
      streamId: input.streamId,
      siteType: String(input.siteType),
      continent: input.continent ?? "",
      country: input.country ?? "",
      digit,
      withOriginal: input.withOriginal === false ? "false" : "true",
    };
    const response = await fetch(
      `${this.signedUrl(PATH.streamDetail, signParams, SIGNATURE.detail, streamQuery, false)}`,
      { headers: headers(this.req()) },
    );
    const buffer = Buffer.from(await response.arrayBuffer());
    const envelope = parseApiEnvelope(buffer);
    if (envelope.message !== "Success") throw new Error(`stream detail failed: ${envelope.message}`);
    const sessionToken = response.headers.get("rb-session");
    if (!sessionToken) throw new Error("stream detail missing session token");
    return { stream: parseStreamDetail(buffer), sessionToken };
  }

  private async get(path: string): Promise<ArrayBuffer> {
    return (await fetch(`${this.baseUrl()}${path}`, { headers: headers(this.req()) })).arrayBuffer();
  }

  private signedUrl(
    path: string,
    params: RequestParams,
    code: number,
    extraQuery: Record<string, string> = {},
    mergeSignParamsIntoQuery = true,
  ): string {
    const suffix = this.signatureKeys.get(code);
    if (!suffix) throw new Error(`missing body signature for ${path}`);
    const query = new URLSearchParams();
    if (mergeSignParamsIntoQuery) {
      for (const [key, value] of Object.entries(sortRequestParams(params))) {
        query.set(key, String(value));
      }
    }
    for (const [key, value] of Object.entries(extraQuery)) {
      query.set(key, value);
    }
    return `${this.baseUrl()}/sfver${requestHashPrefix(params)}${suffix}${path}?${query}`;
  }

  private async signedGet(path: string, params: RequestParams, code: number): Promise<ArrayBuffer> {
    return (await fetch(this.signedUrl(path, params, code), { headers: headers(this.req()) })).arrayBuffer();
  }
}
