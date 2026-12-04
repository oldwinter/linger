import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvelopeSchema {
  $defs: {
    RuntimeDiagnostic: {
      properties: {
        type: {
          enum: string[];
        };
      };
    };
    RuntimeDiagnostics: {
      maxItems: number;
    };
    RunnerHello: {
      properties: {
        runtimes: {
          items: {
            enum: string[];
          };
        };
      };
    };
  };
}

interface DomainSchema {
  components: {
    schemas: {
      LocalRuntimeType: {
        enum: string[];
      };
      LocalComputer: {
        properties: {
          runtimes: {
            maxItems: number;
          };
        };
      };
    };
  };
}

describe("local runtime diagnostic bounds", () => {
  it("sizes Runner Gateway RuntimeDiagnostics and public LocalComputer.runtimes for every supported runtime", () => {
    const envelopePath = fileURLToPath(
      new URL("../runner-gateway/envelope.schema.json", import.meta.url),
    );
    const domainPath = fileURLToPath(
      new URL("../openapi/components/domain.yaml", import.meta.url),
    );
    const envelope = JSON.parse(
      readFileSync(envelopePath, "utf8"),
    ) as EnvelopeSchema;
    const domain = parse(readFileSync(domainPath, "utf8")) as DomainSchema;

    const diagnosticRuntimes =
      envelope.$defs.RuntimeDiagnostic.properties.type.enum;
    const helloRuntimes =
      envelope.$defs.RunnerHello.properties.runtimes.items.enum;
    const publicRuntimes = domain.components.schemas.LocalRuntimeType.enum;

    expect(helloRuntimes).toEqual(diagnosticRuntimes);
    expect(publicRuntimes).toEqual(diagnosticRuntimes);
    expect(envelope.$defs.RuntimeDiagnostics.maxItems).toBeGreaterThanOrEqual(
      diagnosticRuntimes.length,
    );
    expect(
      domain.components.schemas.LocalComputer.properties.runtimes.maxItems,
    ).toBeGreaterThanOrEqual(publicRuntimes.length);
  });
});
