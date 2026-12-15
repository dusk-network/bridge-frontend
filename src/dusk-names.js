import { createDuskNames as createNames } from "@dusk-network/protocols/domains";

const loadReader = () =>
  Promise.all([import("@duskdomains/sdk/lens-reader"), import("@duskdomains/sdk/releases")]).then(
    ([{ createLensReader }, { releaseFor }]) => ({ createLensReader, releaseFor }),
  );

// Load the pinned lens only for the first lookup. Retry a failed load next time.
export function createDuskNames({ chainId, fetch = globalThis.fetch?.bind(globalThis), load = loadReader, nodeUrl, now }) {
  let reader;
  function lens() {
    reader ??= load().then(({ createLensReader, releaseFor }) => {
      const release = releaseFor(chainId);
      return release ? createLensReader(release, { artifactBaseUrl: release.artifactBaseUrl, fetch, nodeUrl }) : null;
    }).catch((error) => {
      reader = null;
      throw error;
    });
    return reader;
  }

  const names = createNames({
    now,
    reader: {
      resolve: async (...args) => (await lens())?.resolve(...args) ?? { status: "Unsupported" },
      verifyPrimary: async (key) => (await lens())?.verifyPrimary(key) ?? null,
    },
  });
  return Object.freeze({
    async primaryName(account) {
      const result = await names.primaryName(account);
      if (!result.ok) throw new Error("Couldn't verify the primary name.");
      return result.name ?? "";
    },
    async resolveName(name) {
      const result = await names.resolveName(name);
      if (result.account) return { account: result.account };
      // An active name can have a shielded address only.
      if (result.ok) return { status: "Active" };
      if (result.rawStatus) return { status: result.rawStatus };
      throw new Error("Couldn't look up the name.");
    },
  });
}
