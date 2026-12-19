import { expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

it("sends GPT Image 2.6 reference images as multipart instead of falling back after a proxy 400", async () => {
	const temp = TempDir.createSync("@image-gen-proxy-");
	const authStorage = createInMemoryAuthStorage();
	const imagePaths: string[] = [];
	try {
		const settings = Settings.isolated({ modelRoles: { image: "openai-codex/gpt-image-2.6-flare" } });
		const modelsPath = temp.join("models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"openai-codex": {
						baseUrl: "https://proxy.example/backend-api",
						api: "openai-codex-responses",
						apiKey: "proxy-key",
						models: ["gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2.6-flare"].map(id => ({
							id,
							api: "openai-images",
							baseUrl: "https://proxy.example/v1",
							input: ["text", "image"],
						})),
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath, { settings });
		const requests: Request[] = [];
		const data = Buffer.from("reference-image").toString("base64");
		const fetchMock: FetchImpl = async (input, init) => {
			const request = new Request(input.toString(), init);
			requests.push(request);
			if (request.url.endsWith("/images/edits") && request.headers.get("content-type") === "application/json") {
				return Response.json({ error: { message: "Missing required parameter: 'images'." } }, { status: 400 });
			}
			return Response.json({ data: [{ b64_json: data, media_type: "image/png" }] });
		};
		const ctx: CustomToolContext = {
			fetch: fetchMock,
			sessionManager: SessionManager.inMemory(temp.path()),
			modelRegistry: registry,
			settings,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const generated = await imageGenTool.execute(
			"default-image",
			{
				prompt: "a blue circle",
				size: "4K",
				aspect_ratio: "16:9",
				quality: "max",
				complexity: "medium",
				background: "opaque",
				format: "jpeg",
				compression: 0,
			},
			undefined,
			ctx,
		);
		imagePaths.push(...(generated.details?.imagePaths ?? []));
		const selected = await imageGenTool.execute(
			"selected-image",
			{ prompt: "a blue circle", model: "openai-codex/gpt-image-2.5-flare" },
			undefined,
			ctx,
		);
		imagePaths.push(...(selected.details?.imagePaths ?? []));
		const mask = encodeRawPng(new Uint8Array(4 * 4 * 4), 4, 4, 4);
		await Bun.write(temp.join("mask.png"), mask);
		const edited = await imageGenTool.execute(
			"edit-image",
			{
				prompt: "change the circle to red",
				model: "openai-codex/gpt-image-2.5-sunburst",
				input: [`data:image/png;base64,${data}`],
				mask: "mask.png",
				format: "webp",
				compression: 0,
			},
			undefined,
			ctx,
		);
		imagePaths.push(...(edited.details?.imagePaths ?? []));
		const flare = await imageGenTool.execute("info", { info: "openai-codex/gpt-image-2.6-flare" }, undefined, ctx);
		expect(flare.content[0]).toMatchObject({ text: expect.not.stringContaining("input_fidelity") });
		await expect(
			imageGenTool.execute(
				"unsupported",
				{
					prompt: "preserve the circle",
					input: ["mask.png"],
					input_fidelity: "high",
				},
				undefined,
				ctx,
			),
		).rejects.toThrow("input_fidelity");
		const multiEdit = await imageGenTool.execute(
			"edit-multiple-images",
			{
				prompt: "combine the reference images",
				markup: "mask.png",
				complexity: "low",
				format: "gif",
				frame_count: 6,
				frame_duration_ms: 120,
				input: [
					`data:image/png;base64,${data}`,
					`data:image/png;base64,${Buffer.from("second-reference-image").toString("base64")}`,
				],
			},
			undefined,
			ctx,
		);
		imagePaths.push(...(multiEdit.details?.imagePaths ?? []));

		expect(requests.map(request => request.url)).toEqual([
			"https://proxy.example/v1/images/generations",
			"https://proxy.example/v1/images/generations",
			"https://proxy.example/v1/images/edits",
			"https://proxy.example/v1/images/edits",
		]);
		expect(await requests[0].json()).toMatchObject({
			model: "gpt-image-2.6-flare",
			prompt: "a blue circle",
			size: "3840x2160",
			quality: "max",
			complexity: "medium",
			background: "opaque",
			output_format: "jpeg",
			output_compression: 0,
		});
		expect(await requests[1].json()).toMatchObject({ model: "gpt-image-2.5-flare" });
		const form = await requests[2].formData();
		expect(form.get("model")).toBe("gpt-image-2.5-sunburst");
		expect(form.has("input_fidelity")).toBe(false);
		expect(form.get("output_format")).toBe("webp");
		expect(form.get("output_compression")).toBe("0");
		const uploadedMask = form.get("mask");
		if (!(uploadedMask instanceof File)) throw new Error("Expected a multipart mask");
		expect((await uploadedMask.bytes()).toBase64()).toBe(mask.toBase64());
		const reference = form.get("image");
		if (!(reference instanceof File)) throw new Error("Expected the edit reference as an uploaded file");
		expect(await reference.text()).toBe("reference-image");
		const multiForm = await requests[3].formData();
		expect(multiForm.get("model")).toBe("gpt-image-2.6-flare");
		expect(multiForm.get("complexity")).toBe("low");
		expect(multiForm.get("output_format")).toBe("gif");
		expect(multiForm.get("frame_count")).toBe("6");
		expect(multiForm.get("frame_duration_ms")).toBe("120");
		const markup = multiForm.get("markup");
		if (!(markup instanceof File)) throw new Error("Missing markup overlay");
		expect((await markup.bytes()).toBase64()).toBe(mask.toBase64());
		const references = await Promise.all(
			multiForm.getAll("image[]").map(reference => {
				if (!(reference instanceof File)) throw new Error("Expected the edit reference as an uploaded file");
				return reference.text();
			}),
		);
		expect(references).toEqual(["reference-image", "second-reference-image"]);
		expect(generated.details?.model).toBe("gpt-image-2.6-flare");
		expect(selected.details?.model).toBe("gpt-image-2.5-flare");
		expect(edited.details?.model).toBe("gpt-image-2.5-sunburst");
		expect(multiEdit.details?.model).toBe("gpt-image-2.6-flare");
	} finally {
		authStorage.close();
		await Promise.all(imagePaths.map(imagePath => removeWithRetries(imagePath)));
		await temp.remove();
	}
});
