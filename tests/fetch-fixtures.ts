export const fetchUrl = (input: Parameters<typeof fetch>[0]): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

export const textBody = (body: RequestInit["body"]): string => {
  if (typeof body !== "string") {
    throw new TypeError("Expected a text request body");
  }
  return body;
};
