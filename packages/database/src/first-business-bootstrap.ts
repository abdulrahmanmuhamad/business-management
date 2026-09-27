import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export interface FirstBusinessBootstrapInput {
  readonly ownerEmail: string;
  readonly legalName: string;
  readonly displayName: string;
  readonly locationName: string;
  readonly addressText: string;
  readonly timezone: string;
  readonly currency: string;
  readonly locationType: "gas_station" | "restaurant";
  readonly businessDayCutoff: string;
  readonly pncWindowCutoff: string;
}

export interface FirstBusinessBootstrapResult {
  readonly tenant_id: string;
  readonly legal_entity_id: string;
  readonly location_id: string;
  readonly owner_user_id: string;
  readonly owner_membership_id: string;
  readonly display_name: string;
  readonly legal_name: string;
  readonly location_name: string;
  readonly location_type: "gas_station" | "restaurant";
  readonly timezone: string;
  readonly currency: string;
  readonly address_recorded_as_bootstrap_metadata: string;
}

export async function bootstrapFirstBusiness(
  pool: DatabasePool,
  input: FirstBusinessBootstrapInput
): Promise<FirstBusinessBootstrapResult> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: FirstBusinessBootstrapResult }>(
      `SELECT bm.bootstrap_first_business(
        $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::time,$10::time
      ) AS result`,
      [
        input.ownerEmail,
        input.legalName,
        input.displayName,
        input.locationName,
        input.addressText,
        input.timezone,
        input.currency,
        input.locationType,
        input.businessDayCutoff,
        input.pncWindowCutoff
      ]
    );
    const row = result.rows[0]?.result;
    if (row === undefined) throw new Error("First-business bootstrap did not return a result.");
    return row;
  });
}
