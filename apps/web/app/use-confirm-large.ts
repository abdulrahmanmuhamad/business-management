"use client";

import { useCallback } from "react";
import { confirmLargeAmount } from "./module-client-utils";
import { useConfirm } from "./confirm-dialog";

/** confirmLargeAmount wired to the confirm dialog. */
export function useConfirmLarge() {
  const confirm = useConfirm();
  return useCallback((minorUnits: string, canConfirm: boolean, limitMinorUnits?: bigint) =>
    confirmLargeAmount(minorUnits, canConfirm, limitMinorUnits, async (message) =>
      (await confirm({ title: "Large amount", message, confirmLabel: "Yes, save it", cancelLabel: "Check the amount" })).confirmed), [confirm]);
}
