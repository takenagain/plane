/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// plane imports
import { API_BASE_URL } from "@plane/constants";

/**
 * @description combine the file path with the base URL
 * @param {string} path
 * @returns {string} final URL with the base URL
 */
export const getFileURL = (path: string): string | undefined => {
  if (!path) return undefined;
  const isValidURL = path.startsWith("http");
  if (isValidURL) return path;
  return `${API_BASE_URL}${path}`;
};

/**
 * @description this function returns the assetId from the asset source
 * @param {string} src
 * @returns {string} assetId
 */
export const getAssetIdFromUrl = (src: string): string => {
  let url: URL;
  try {
    // read the key from a path normalised the way the browser normalises a request URL: query string
    // and hash dropped, dot segments and backslashes resolved (the base lets a relative source parse)
    url = new URL(src, "http://localhost");
  } catch {
    return "";
  }
  // paths of other schemes are not normalised that way
  if (!/^https?:$/.test(url.protocol)) return "";
  // drop a trailing slash (legacy URLs end in /<key>/) and keep the last path segment
  const assetUrl = url.pathname.replace(/\/$/, "").split("/").pop() ?? "";
  // the key is placed in an API path, so it must not carry an encoded path separator
  if (/%2f|%5c/i.test(assetUrl)) return "";
  return assetUrl;
};
