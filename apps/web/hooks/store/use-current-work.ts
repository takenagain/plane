/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useContext } from "react";
import { StoreContext } from "@/lib/store-context";
import type { ICurrentWorkStore } from "@/store/current-work.store";

export const useCurrentWork = (): ICurrentWorkStore => {
  const context = useContext(StoreContext);
  if (context === undefined) throw new Error("useCurrentWork must be used within StoreProvider");
  return context.currentWork;
};
