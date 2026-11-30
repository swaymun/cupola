import { describe, expect, test } from "bun:test";

import { RequestIds } from "./tunnel.ts";

const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("request ids between T3's web client and the T3 socket", () => {
  test("a numeric id goes to the host as its decimal string and comes back as the number", () => {
    const ids = new RequestIds();
    const request = '{"_tag":"Request","id":0,"tag":"subscribeServerConfig","payload":{},"headers":[],"traceId":"t","spanId":"s","sampled":true}';
    const sent = ids.toT3(request, parse(request));
    expect(parse(sent)).toEqual({ ...parse(request), id: "0" });

    const chunk = '{"_tag":"Chunk","requestId":"0","values":[{"requestId":"0","text":"\\"requestId\\":\\"0\\""}]}';
    // Only the frame's own id changes; the same text inside its values does not.
    expect(ids.toTab(chunk, parse(chunk))).toBe(
      '{"_tag":"Chunk","requestId":0,"values":[{"requestId":"0","text":"\\"requestId\\":\\"0\\""}]}',
    );
    const exit = '{"_tag":"Exit","requestId":"0","exit":{"_tag":"Success","value":null}}';
    expect(parse(ids.toTab(exit, parse(exit)))).toEqual({ ...parse(exit), requestId: 0 });
    // After its Exit the id is no longer the tab's number: a later string id "0" passes unchanged.
    expect(ids.toTab(exit, parse(exit))).toBe(exit);
  });

  test("the tab's Ack and Interrupt name the request as the host sent it", () => {
    const ids = new RequestIds();
    for (const tag of ["Ack", "Interrupt"]) {
      const frame = `{"_tag":"${tag}","requestId":7}`;
      expect(parse(ids.toT3(frame, parse(frame)))).toEqual({ _tag: tag, requestId: "7" });
    }
  });

  test("string ids, pings and T3's own frames pass byte for byte", () => {
    const ids = new RequestIds();
    for (const frame of [
      '{"_tag":"Request","id":"12","tag":"server.getConfig","payload":{},"headers":[]}',
      '{"_tag":"Ping"}',
      '{"_tag":"Ack","requestId":"12"}',
    ]) {
      expect(ids.toT3(frame, parse(frame))).toBe(frame);
    }
    for (const frame of ['{"_tag":"Pong"}', '{"_tag":"Exit","requestId":"12","exit":{"_tag":"Success","value":1}}']) {
      expect(ids.toTab(frame, parse(frame))).toBe(frame);
    }
    expect(ids.toT3("not json", undefined)).toBe("not json");
  });
});
