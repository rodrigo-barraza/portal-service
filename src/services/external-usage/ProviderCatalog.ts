// ─── Provider Catalog ───────────────────────────────────────
// Names, categories and documentation for the third-party APIs our own
// records know about: LLM providers by id, data APIs by hostname.

import {
  PROVIDERS,
  PROVIDER_LABELS,
} from "@rodrigo-barraza/utilities-library/taxonomy";
import { resolveGoogleHost } from "./GoogleApiCatalog.ts";

// LLM provider identifiers are namespaced so the time-series route can
// tell them apart from hostnames ("llm:openai" vs "api.ebay.com").
export const LLM_IDENTIFIER_PREFIX = "llm:";
export const GEMINI_LLM_IDENTIFIER = `${LLM_IDENTIFIER_PREFIX}${PROVIDERS.GOOGLE}`;

interface ProviderMetadata {
  displayName: string;
  category: string;
  documentationUrl: string;
}

const LLM_PROVIDER_METADATA: Record<string, ProviderMetadata> = {
  [PROVIDERS.GOOGLE]: {
    displayName: "Gemini API",
    category: "AI / LLM",
    documentationUrl: "https://ai.google.dev/gemini-api/docs",
  },
  [PROVIDERS.OPENAI]: {
    displayName: "OpenAI API",
    category: "AI / LLM",
    documentationUrl: "https://platform.openai.com/docs",
  },
  [PROVIDERS.ANTHROPIC]: {
    displayName: "Anthropic API",
    category: "AI / LLM",
    documentationUrl: "https://docs.anthropic.com",
  },
  [PROVIDERS.MOONSHOT]: {
    displayName: "Moonshot (Kimi) API",
    category: "AI / LLM",
    documentationUrl: "https://platform.moonshot.ai/docs",
  },
  [PROVIDERS.ELEVENLABS]: {
    displayName: "ElevenLabs API",
    category: "Voice",
    documentationUrl: "https://elevenlabs.io/docs",
  },
  [PROVIDERS.INWORLD]: {
    displayName: "Inworld API",
    category: "Voice",
    documentationUrl: "https://docs.inworld.ai",
  },
};

/** Curated card metadata for an LLM provider, or a label-derived fallback. */
export function resolveLlmProvider(provider: string): ProviderMetadata {
  return (
    LLM_PROVIDER_METADATA[provider] ?? {
      displayName: `${PROVIDER_LABELS[provider] || provider} API`,
      category: "AI / LLM",
      documentationUrl: "",
    }
  );
}

// Known tools-service hosts → friendly provider cards. Multiple hosts can
// collapse into one provider key (e.g. api + accounts endpoints). Anything
// not listed still appears, grouped by hostname with a prettified name.
export interface HostProviderMetadata extends ProviderMetadata {
  key: string;
}

const KNOWN_HOST_PROVIDERS: Record<string, HostProviderMetadata> = {
  "api.ebay.com": {
    key: "api.ebay.com",
    displayName: "eBay API",
    category: "Commerce",
    documentationUrl: "https://developer.ebay.com/docs",
  },
  "openapi.etsy.com": {
    key: "openapi.etsy.com",
    displayName: "Etsy API",
    category: "Commerce",
    documentationUrl: "https://developers.etsy.com",
  },
  "api.spotify.com": {
    key: "api.spotify.com",
    displayName: "Spotify Web API",
    category: "Music",
    documentationUrl: "https://developer.spotify.com/documentation/web-api",
  },
  "accounts.spotify.com": {
    key: "api.spotify.com",
    displayName: "Spotify Web API",
    category: "Music",
    documentationUrl: "https://developer.spotify.com/documentation/web-api",
  },
  "musicbrainz.org": {
    key: "musicbrainz.org",
    displayName: "MusicBrainz API",
    category: "Music",
    documentationUrl: "https://musicbrainz.org/doc/MusicBrainz_API",
  },
  "oauth.reddit.com": {
    key: "reddit.com",
    displayName: "Reddit API",
    category: "Social",
    documentationUrl: "https://www.reddit.com/dev/api",
  },
  "www.reddit.com": {
    key: "reddit.com",
    displayName: "Reddit API",
    category: "Social",
    documentationUrl: "https://www.reddit.com/dev/api",
  },
  "api.themoviedb.org": {
    key: "api.themoviedb.org",
    displayName: "TMDb API",
    category: "Media",
    documentationUrl: "https://developer.themoviedb.org",
  },
  "api.tvmaze.com": {
    key: "api.tvmaze.com",
    displayName: "TVMaze API",
    category: "Media",
    documentationUrl: "https://www.tvmaze.com/api",
  },
  "api.jikan.moe": {
    key: "api.jikan.moe",
    displayName: "Jikan (MyAnimeList) API",
    category: "Media",
    documentationUrl: "https://docs.api.jikan.moe",
  },
  "api.search.brave.com": {
    key: "api.search.brave.com",
    displayName: "Brave Search API",
    category: "Search",
    documentationUrl:
      "https://api-dashboard.search.brave.com/app/documentation",
  },
  "finnhub.io": {
    key: "finnhub.io",
    displayName: "Finnhub API",
    category: "Finance",
    documentationUrl: "https://finnhub.io/docs/api",
  },
  "api.stlouisfed.org": {
    key: "api.stlouisfed.org",
    displayName: "FRED API",
    category: "Finance",
    documentationUrl: "https://fred.stlouisfed.org/docs/api/fred",
  },
  "api.eia.gov": {
    key: "api.eia.gov",
    displayName: "EIA API",
    category: "Finance",
    documentationUrl: "https://www.eia.gov/opendata",
  },
  "www.eia.gov": {
    key: "api.eia.gov",
    displayName: "EIA API",
    category: "Finance",
    documentationUrl: "https://www.eia.gov/opendata",
  },
  "api.nasa.gov": {
    key: "api.nasa.gov",
    displayName: "NASA API",
    category: "Space",
    documentationUrl: "https://api.nasa.gov",
  },
  "app.ticketmaster.com": {
    key: "app.ticketmaster.com",
    displayName: "Ticketmaster Discovery API",
    category: "Events",
    documentationUrl: "https://developer.ticketmaster.com",
  },
  "api.seatgeek.com": {
    key: "api.seatgeek.com",
    displayName: "SeatGeek API",
    category: "Events",
    documentationUrl: "https://platform.seatgeek.com",
  },
  "en.wikipedia.org": {
    key: "en.wikipedia.org",
    displayName: "Wikipedia API",
    category: "Knowledge",
    documentationUrl: "https://en.wikipedia.org/api/rest_v1",
  },
  "openlibrary.org": {
    key: "openlibrary.org",
    displayName: "Open Library API",
    category: "Knowledge",
    documentationUrl: "https://openlibrary.org/developers/api",
  },
  "restcountries.com": {
    key: "restcountries.com",
    displayName: "REST Countries API",
    category: "Knowledge",
    documentationUrl: "https://restcountries.com",
  },
  "api.open-meteo.com": {
    key: "api.open-meteo.com",
    displayName: "Open-Meteo API",
    category: "Weather",
    documentationUrl: "https://open-meteo.com/en/docs",
  },
  "hacker-news.firebaseio.com": {
    key: "hacker-news.firebaseio.com",
    displayName: "Hacker News API",
    category: "Social",
    documentationUrl: "https://github.com/HackerNews/API",
  },
  "api.producthunt.com": {
    key: "api.producthunt.com",
    displayName: "Product Hunt API",
    category: "Social",
    documentationUrl: "https://api.producthunt.com/v2/docs",
  },
  "api.github.com": {
    key: "api.github.com",
    displayName: "GitHub API",
    category: "Utility",
    documentationUrl: "https://docs.github.com/rest",
  },
  "ipinfo.io": {
    key: "ipinfo.io",
    displayName: "IPinfo API",
    category: "Utility",
    documentationUrl: "https://ipinfo.io/developers",
  },
};

/** "api.some-provider.com" → "Api Some Provider Com" minus noise words. */
export function prettifyHostname(hostname: string): string {
  return hostname
    .replace(/^(www|api|apis|app)\./, "")
    .split(/[.-]/)
    .filter(
      (word) =>
        word &&
        word !== "com" &&
        word !== "org" &&
        word !== "net" &&
        word !== "io" &&
        word !== "gov",
    )
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function isGoogleApiHost(host: string): boolean {
  return host.endsWith(".googleapis.com");
}

export function resolveHostProvider(hostname: string): HostProviderMetadata {
  if (isGoogleApiHost(hostname)) {
    const { displayName, category, documentationUrl } =
      resolveGoogleHost(hostname);
    return { key: hostname, displayName, category, documentationUrl };
  }
  return (
    KNOWN_HOST_PROVIDERS[hostname] ?? {
      key: hostname,
      displayName: prettifyHostname(hostname) || hostname,
      category: "Other",
      documentationUrl: `https://${hostname}`,
    }
  );
}

/** Hosts that roll up into the given provider key (for time-series). */
export function hostsForProviderKey(providerKey: string): string[] {
  const hosts = Object.entries(KNOWN_HOST_PROVIDERS)
    .filter(([, metadata]) => metadata.key === providerKey)
    .map(([host]) => host);
  return hosts.length > 0 ? hosts : [providerKey];
}
