export interface SimtryxUserScore {
  user: string;
  success: number; // 0 to 1
}

export interface SimtryxDebriefingQuestion {
  title: string;
  options: string[];
  correctOption: number;
  userAnswers?: {
    user: string;
    selectedOption: number;
  }[];
}

export interface SimtryxChecklistAction {
  title: string;
  success: number;
}

export interface SimtryxChecklistCategory {
  categoryTitle: string;
  required?: SimtryxChecklistAction[];
  optional?: SimtryxChecklistAction[];
  unnecessary?: SimtryxChecklistAction[];
}

export interface SimtryxSimulation {
  id: string;
  sceneryID: string;
  startTime: string;
  endTime: string;
  startUser: string;
  results: {
    users?: SimtryxUserScore[];
    debriefing?: {
      questions?: SimtryxDebriefingQuestion[];
    };
    checklist?: {
      success: number;
      actionsData?: SimtryxChecklistCategory[];
    }[];
  };
}

export const SCENARIO_NAMES_MAP: Record<string, string> = {
  'advance-anaphylacticshock-p0': 'Shock Anafiláctico Avanzado',
  'advance-acute_ischemic_stroke-p0': 'Ataque Cerebrovascular (ACV) Isquémico',
  'advance-congestiveheart-p1': 'Insuficiencia Cardíaca Congestiva Avanzada',
  'advance-internaltrauma-p0': 'Trauma Abdominal / Interno Severo (Fase 1)',
  'advance-internaltrauma-p1': 'Trauma Abdominal / Interno Severo (Fase 2)',
  'abdominal_sepsis-p0': 'Sepsis de Foco Abdominal',
  'basic-cirrhosis-p0': 'Cirrosis Hepática y Complicaciones (Caso A)',
  'basic-cirrhosis-p1': 'Cirrosis Hepática y Hemorragia Digestiva (Caso B)',
  'basic-cirrhosis-p2': 'Cirrosis Descompensada (Caso C)',
  'procedure-burnwoundcare': 'Curación y Manejo de Quemaduras Extensas',
  's060-advanced-asthma': 'Crisis Asmática Severa / Estado Asmático',
};

export function getScenarioFriendlyName(id: string): string {
  if (SCENARIO_NAMES_MAP[id]) return SCENARIO_NAMES_MAP[id];
  // Formatear automáticamente si no está en el mapa
  return id
    .replace(/^s\d+-/, '')
    .replace(/-p\d+$/, '')
    .split(/[-_]/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

type SimtryxActionIds = {
  summaryPage: string;
  details: string;
};

type SimtryxSummaryPage = {
  items?: SimtryxSimulation[];
  nextCursor?: string | null;
};

export type GetAllSimulationsOptions = {
  includeDetails?: boolean;
  forceRefresh?: boolean;
};

export class SimtryxClient {
  private baseUrl: string;
  private cookies: Map<string, string> = new Map();
  private actionIds: SimtryxActionIds | null = null;
  private cachedSimulations: SimtryxSimulation[] | null = null;
  private cacheTimestamp = 0;
  private inFlightFetch: Promise<SimtryxSimulation[]> | null = null;
  private detailsCache = new Map<string, SimtryxSimulation['results']>();
  private readonly cacheTtlMs = 5 * 60 * 1000;

  constructor(baseUrl = process.env.SIMTRYX_BASE_URL || 'https://platform.simtryx.com') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  private updateCookies(setCookieHeaders: string[] | null) {
    if (!setCookieHeaders) return;
    for (const header of setCookieHeaders) {
      const parts = header.split(';')[0].split('=');
      if (parts.length >= 2) {
        const name = parts[0].trim();
        const value = parts.slice(1).join('=').trim();
        this.cookies.set(name, value);
      }
    }
  }

  private getCookieString(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  public hasSession(): boolean {
    return Array.from(this.cookies.keys()).some(
      (k) => k.includes('session-token') || k.includes('session')
    );
  }

  /**
   * Obtiene el token CSRF y la cookie inicial de Auth.js
   */
  async getCsrf(): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/auth/csrf`, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Accept': 'application/json',
      },
      cache: 'no-store',
    });

    const rawCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    this.updateCookies(rawCookies);

    if (!res.ok) {
      throw new Error(`Error obteniendo CSRF de Simtryx: HTTP ${res.status}`);
    }

    const data = await res.json();
    return data.csrfToken;
  }

  /**
   * Inicia sesión con credenciales
   */
  async login(email?: string, password?: string): Promise<{ success: boolean; error?: string }> {
    const userEmail = email || process.env.SIMTRYX_EMAIL;
    const userPass = password || process.env.SIMTRYX_PASSWORD;

    if (!userEmail || !userPass) {
      return { success: false, error: 'Credenciales no configuradas en .env.local' };
    }

    try {
      this.cookies.clear();
      const csrfToken = await this.getCsrf();

      const formParams = new URLSearchParams();
      formParams.append('csrfToken', csrfToken);
      formParams.append('email', userEmail);
      formParams.append('password', userPass);
      formParams.append('redirect', 'false');
      formParams.append('callbackUrl', `${this.baseUrl}/`);
      formParams.append('json', 'true');

      const res = await fetch(`${this.baseUrl}/api/auth/callback/credentials`, {
        method: 'POST',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': this.getCookieString(),
          'Accept': 'application/json',
        },
        body: formParams.toString(),
        redirect: 'manual',
        cache: 'no-store',
      });

      const postCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      this.updateCookies(postCookies);

      const hasSessionCookie = this.hasSession();
      if (!hasSessionCookie) {
        const location = res.headers.get('location') || '';
        let authError = '';
        if (location) {
          try {
            const parsedLoc = new URL(location, this.baseUrl);
            authError = parsedLoc.searchParams.get('error') || '';
          } catch {
            // ignore malformed location
          }
        }
        const detail = authError ? ` (${authError})` : '';
        return {
          success: false,
          error: `Credenciales inválidas o error de inicio de sesión (HTTP ${res.status}${detail})`,
        };
      }

      return { success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    }
  }

  private async ensureSession(): Promise<void> {
    if (!this.hasSession()) {
      const loginRes = await this.login();
      if (!loginRes.success) {
        throw new Error(`Error de autenticación con Simtryx: ${loginRes.error}`);
      }
    }
  }

  /**
   * Descubre dinámicamente los IDs actuales de Server Actions desde /all-simulations
   */
  private async discoverActionIds(): Promise<SimtryxActionIds> {
    if (this.actionIds) {
      return this.actionIds;
    }

    await this.ensureSession();

    const fetchPage = () =>
      fetch(`${this.baseUrl}/all-simulations`, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Cookie': this.getCookieString(),
        },
        redirect: 'manual',
        cache: 'no-store',
      });

    let pageRes = await fetchPage();
    this.updateCookies(pageRes.headers.getSetCookie ? pageRes.headers.getSetCookie() : []);

    if (
      pageRes.status === 301 ||
      pageRes.status === 302 ||
      pageRes.status === 307 ||
      pageRes.status === 308 ||
      pageRes.status === 401 ||
      pageRes.status === 403
    ) {
      const relogin = await this.login();
      if (!relogin.success) {
        throw new Error(`Error de autenticación con Simtryx: ${relogin.error}`);
      }
      pageRes = await fetchPage();
      this.updateCookies(pageRes.headers.getSetCookie ? pageRes.headers.getSetCookie() : []);
    }

    if (!pageRes.ok) {
      throw new Error(`Error accediendo a /all-simulations en Simtryx: HTTP ${pageRes.status}`);
    }

    const html = await pageRes.text();
    const rawChunks = Array.from(
      new Set(html.match(/\/_next\/static\/chunks\/[^'"<>\s]+\.js/g) || [])
    );
    const prioritizedChunks = [
      ...rawChunks.filter((c) => c.includes('all-simulations')),
      ...rawChunks.filter((c) => !c.includes('all-simulations') && c.includes('/app/')),
    ];

    let summaryPage = '';
    let details = '';
    const refRegex =
      /createServerReference\)\(["']([a-f0-9]{40,44})["'],[^,]+,[^,]+,[^,]+,["']([^"']+)["']/g;

    for (const chunkPath of prioritizedChunks) {
      const chunkRes = await fetch(`${this.baseUrl}${chunkPath}`, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Cookie': this.getCookieString(),
        },
        cache: 'no-store',
      });
      if (!chunkRes.ok) continue;

      const chunkText = await chunkRes.text();
      for (const match of chunkText.matchAll(refRegex)) {
        const [, id, name] = match;
        if (name === 'getAllSimulationSummaryPage') summaryPage = id;
        if (name === 'getAllSimulationDetails') details = id;
      }

      if (summaryPage && details) break;
    }

    if (!summaryPage || !details) {
      const missing: string[] = [];
      if (!summaryPage) missing.push('getAllSimulationSummaryPage');
      if (!details) missing.push('getAllSimulationDetails');
      throw new Error(
        `No se pudieron detectar las Server Actions de Simtryx (${missing.join(', ')})`
      );
    }

    this.actionIds = { summaryPage, details };
    return this.actionIds;
  }

  private parseFlightResponse<T>(buf: Buffer, actionKey: string): T {
    const rows = new Map<string, { type: 'T' | 'J'; value: string }>();
    let pos = 0;

    while (pos < buf.length) {
      while (pos < buf.length && (buf[pos] === 0x0d || buf[pos] === 0x0a)) {
        pos++;
      }
      if (pos >= buf.length) break;

      const colonIdx = buf.indexOf(0x3a, pos);
      if (colonIdx === -1) break;

      const id = buf.subarray(pos, colonIdx).toString('utf8');
      pos = colonIdx + 1;
      if (pos >= buf.length) break;

      if (buf[pos] === 0x54) {
        const commaIdx = buf.indexOf(0x2c, pos + 1);
        if (commaIdx === -1) break;
        const hexLen = buf.subarray(pos + 1, commaIdx).toString('utf8');
        const byteLen = parseInt(hexLen, 16);
        if (Number.isNaN(byteLen) || byteLen < 0) break;
        pos = commaIdx + 1;
        const value = buf.subarray(pos, pos + byteLen).toString('utf8');
        rows.set(id, { type: 'T', value });
        pos += byteLen;
      } else {
        const nlIdx = buf.indexOf(0x0a, pos);
        const end = nlIdx === -1 ? buf.length : nlIdx;
        const value = buf.subarray(pos, end).toString('utf8');
        rows.set(id, { type: 'J', value });
        pos = nlIdx === -1 ? buf.length : nlIdx + 1;
      }
    }

    const row1 = rows.get('1');
    if (!row1) {
      throw new Error(
        `Respuesta inesperada de Simtryx en ${actionKey}: ${buf.subarray(0, 200).toString('utf8')}`
      );
    }

    if (row1.value.startsWith('E{')) {
      throw new Error(`Simtryx devolvió un error en ${actionKey}: ${row1.value.slice(0, 200)}`);
    }

    return JSON.parse(row1.value, (_key, value: unknown) => {
      if (typeof value === 'string' && value.startsWith('$')) {
        const ref = rows.get(value.slice(1));
        if (ref && ref.type === 'T') {
          return ref.value;
        }
      }
      return value;
    }) as T;
  }

  private async callServerAction<T>(
    actionKey: keyof SimtryxActionIds,
    payload: unknown[],
    allowRetry = true,
    rateLimitAttempt = 0
  ): Promise<T> {
    await this.ensureSession();
    const actionIds = await this.discoverActionIds();

    const res = await fetch(`${this.baseUrl}/all-simulations`, {
      method: 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Next-Action': actionIds[actionKey],
        'Content-Type': 'text/plain;charset=UTF-8',
        'Accept': 'text/x-component',
        'Cookie': this.getCookieString(),
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      cache: 'no-store',
    });

    this.updateCookies(res.headers.getSetCookie ? res.headers.getSetCookie() : []);

    if (res.status === 429 && rateLimitAttempt < 4) {
      await res.arrayBuffer();
      const retryAfterHeader = res.headers.get('retry-after');
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : 500 * Math.pow(2, rateLimitAttempt) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return this.callServerAction<T>(actionKey, payload, allowRetry, rateLimitAttempt + 1);
    }

    if (res.status === 404 && allowRetry) {
      this.actionIds = null;
      await this.discoverActionIds();
      return this.callServerAction<T>(actionKey, payload, false, rateLimitAttempt);
    }

    if (
      (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) &&
      allowRetry
    ) {
      const relogin = await this.login();
      if (!relogin.success) {
        throw new Error(`Error de autenticación con Simtryx: ${relogin.error}`);
      }
      return this.callServerAction<T>(actionKey, payload, false, rateLimitAttempt);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Error invocando acción ${actionKey} en Simtryx: HTTP ${res.status} - ${text.slice(0, 200)}`
      );
    }

    const buf = Buffer.from(await res.arrayBuffer());
    return this.parseFlightResponse<T>(buf, actionKey);
  }

  private needsDetailHydration(sim: SimtryxSimulation): boolean {
    const checklist = sim.results?.checklist || [];
    for (const chk of checklist) {
      for (const cat of chk.actionsData || []) {
        if (!cat.categoryTitle) return true;
        const actions = [
          ...(cat.required || []),
          ...(cat.optional || []),
          ...(cat.unnecessary || []),
        ];
        if (actions.some((a) => !a.title)) return true;
      }
    }

    const questions = sim.results?.debriefing?.questions || [];
    for (const q of questions) {
      if (!q.title || !q.options || q.options.length === 0) return true;
    }

    return false;
  }

  async getSimulationDetails(id: string): Promise<SimtryxSimulation> {
    return this.callServerAction<SimtryxSimulation>('details', [id]);
  }

  private async fetchAllSimulationsFromRemote(includeDetails: boolean): Promise<SimtryxSimulation[]> {
    await this.ensureSession();

    const byId = new Map<string, SimtryxSimulation>();
    let cursor: string | null = null;
    const maxPages = 100;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page: SimtryxSummaryPage = await this.callServerAction<SimtryxSummaryPage>(
        'summaryPage',
        [cursor]
      );
      const items = page.items || [];
      for (const item of items) {
        if (item?.id) {
          byId.set(item.id, item);
        }
      }

      cursor = page.nextCursor || null;
      if (!cursor || items.length === 0) {
        break;
      }
    }

    const simulations = Array.from(byId.values());

    if (includeDetails) {
      const toHydrate: SimtryxSimulation[] = [];
      for (const s of simulations) {
        if (!this.needsDetailHydration(s)) continue;
        const cachedResults = this.detailsCache.get(s.id);
        if (cachedResults) {
          s.results = cachedResults;
        } else {
          toHydrate.push(s);
        }
      }

      const CONCURRENCY = 4;
      let nextIdx = 0;

      const worker = async () => {
        while (nextIdx < toHydrate.length) {
          const current = toHydrate[nextIdx++];
          try {
            const detail = await this.getSimulationDetails(current.id);
            if (detail?.results) {
              current.results = detail.results;
              this.detailsCache.set(current.id, detail.results);
            }
          } catch (err) {
            console.warn(
              `Advertencia: no se pudo hidratar el detalle de simulación ${current.id}:`,
              err
            );
          }
        }
      };

      const workerCount = Math.min(CONCURRENCY, toHydrate.length);
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }

      this.cachedSimulations = simulations;
      this.cacheTimestamp = Date.now();
    }

    return simulations;
  }

  /**
   * Obtiene la lista completa de todas las simulaciones con resultados y evaluaciones
   */
  async getAllSimulations(options: GetAllSimulationsOptions = {}): Promise<SimtryxSimulation[]> {
    const { includeDetails = true, forceRefresh = false } = options;

    if (
      includeDetails &&
      !forceRefresh &&
      this.cachedSimulations &&
      Date.now() - this.cacheTimestamp < this.cacheTtlMs
    ) {
      return this.cachedSimulations;
    }

    if (includeDetails && !forceRefresh && this.inFlightFetch) {
      return this.inFlightFetch;
    }

    if (includeDetails) {
      const fetchPromise = this.fetchAllSimulationsFromRemote(true).finally(() => {
        if (this.inFlightFetch === fetchPromise) {
          this.inFlightFetch = null;
        }
      });
      this.inFlightFetch = fetchPromise;
      return fetchPromise;
    }

    return this.fetchAllSimulationsFromRemote(false);
  }
}

export const simtryxClient = new SimtryxClient();
