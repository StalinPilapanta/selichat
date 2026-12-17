import { describe, expect, it } from "vitest";
import {
  embeddedSignupLoginOptions,
  embeddedSignupSettings,
  parseEmbeddedSignupMessage,
} from "./embedded-signup.js";

const api = { available: true, appId: "111", configId: "222", graphVersion: "v27.0" };

describe("embedded signup (web)", () => {
  it("el botón solo se muestra con las variables de la web y del API", () => {
    expect(embeddedSignupSettings({ appId: "111", configId: "222" }, api)).toEqual({
      appId: "111",
      configId: "222",
      graphVersion: "v27.0",
    });
    expect(embeddedSignupSettings({}, api)).toBeNull();
    expect(embeddedSignupSettings({ appId: "111" }, api)).toBeNull();
    expect(embeddedSignupSettings({ appId: "111", configId: "222" }, null)).toBeNull();
    // IDs distintos entre web y API: mejor no mostrarlo que fallar al final.
    expect(embeddedSignupSettings({ appId: "111", configId: "999" }, api)).toBeNull();
  });

  it("opciones de FB.login con code y sesión v3", () => {
    expect(embeddedSignupLoginOptions("222")).toEqual({
      config_id: "222",
      response_type: "code",
      override_default_response_type: true,
      extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
    });
  });

  it("lee FINISH, CANCEL y ERROR solo desde facebook.com", () => {
    const finish = JSON.stringify({
      type: "WA_EMBEDDED_SIGNUP",
      event: "FINISH",
      data: { phone_number_id: "P1", waba_id: "W1" },
    });
    expect(parseEmbeddedSignupMessage("https://www.facebook.com", finish)).toEqual({
      kind: "finish",
      phoneNumberId: "P1",
      wabaId: "W1",
    });
    expect(parseEmbeddedSignupMessage("https://web.facebook.com", finish)?.kind).toBe("finish");
    expect(parseEmbeddedSignupMessage("https://evil-facebook.com", finish)).toBeNull();
    expect(parseEmbeddedSignupMessage("https://facebook.com.evil.io", finish)).toBeNull();

    const cancel = parseEmbeddedSignupMessage("https://www.facebook.com", {
      type: "WA_EMBEDDED_SIGNUP",
      event: "CANCEL",
      data: { current_step: "PHONE_NUMBER_SETUP" },
    });
    expect(cancel).toMatchObject({ kind: "cancel" });
    expect(cancel && "message" in cancel ? cancel.message : "").toContain("PHONE_NUMBER_SETUP");

    expect(
      parseEmbeddedSignupMessage(
        "https://www.facebook.com",
        JSON.stringify({
          type: "WA_EMBEDDED_SIGNUP",
          event: "ERROR",
          data: { error_message: "Nombre no válido" },
        }),
      ),
    ).toEqual({ kind: "error", message: "Facebook mostró un error al conectar: Nombre no válido" });

    expect(parseEmbeddedSignupMessage("https://www.facebook.com", "no-json")).toBeNull();
    expect(
      parseEmbeddedSignupMessage("https://www.facebook.com", { type: "OTRO", event: "FINISH" }),
    ).toBeNull();
  });
});
