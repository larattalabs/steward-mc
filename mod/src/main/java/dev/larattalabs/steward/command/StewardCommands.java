package dev.larattalabs.steward.command;

import com.mojang.brigadier.arguments.StringArgumentType;
import dev.larattalabs.architect.api.ArchitectApi;
import dev.larattalabs.architect.api.SiteEvents;
import dev.larattalabs.steward.Steward;
import dev.larattalabs.steward.gateway.ArchitectGateway;
import dev.larattalabs.steward.gateway.CardResult;
import dev.larattalabs.steward.gateway.ConceptCardJob;
import dev.larattalabs.steward.gateway.WorldMode;
import dev.larattalabs.steward.model.Permission;
import dev.larattalabs.steward.service.Actions;
import dev.larattalabs.steward.service.CardService;
import dev.larattalabs.steward.service.SettlementRunner;
import com.mojang.brigadier.arguments.DoubleArgumentType;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import java.util.Map;
import net.fabricmc.fabric.api.command.v2.CommandRegistrationCallback;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.network.chat.Component;

/**
 * {@code /steward}: the settlement commands until the card screen and inbox exist, plus developer commands. Player commands are open to everyone (they are the
 * game's flow and cost only what the player asks for); developer commands, and {@code claim} (a free Founding Stone), need cheats (permission level 2), like
 * Architect's mutating commands.
 * <pre>
 * /steward status                                  Architect API version, features, Claude link, world mode
 * /steward settlements                             the settlements in this world
 * /steward describe &lt;id&gt; &lt;words&gt;                 turn a description into the settlement's concept card (about 2 cents)
 * /steward start &lt;id&gt; &lt;buildings&gt; &lt;budget&gt;        design and build a described settlement
 * /steward approve &lt;id&gt;                           approve what the build waits for: the style bible, the massings, or placing it
 * /steward redirect &lt;id&gt; &lt;lot&gt; &lt;notes&gt;           send one massing back with notes
 * /steward raise &lt;id&gt; &lt;budget&gt;                    raise the budget of a build paused at its soft budget
 * /steward cancel &lt;id&gt;                            stop the build (what is placed stays)
 * /steward show|hide &lt;id&gt;                         show or hide the build's massings as ghosts on their lots
 * /steward expand &lt;id&gt;                            grow the claim one size step (S 97, M 129, L 193, XL 257 across)
 * /steward updates                                look again for newer versions of placed buildings (the inbox offers them)
 * /steward undo &lt;id&gt;                              remove the newest placed project and restore the land exactly
 * /steward repair &lt;id&gt; [confirm]                  (operators) look over a build stuck after an unclean stop, then repair it
 * dev (cheats):
 * /steward claim                                   claim the land under you, as the Founding Stone does
 * /steward survey                                  survey around you and try four test lots
 * /steward card &lt;words&gt;                            parse a card and print it, saving nothing
 * /steward build &lt;buildings&gt; &lt;budget&gt; &lt;words&gt;     card, layout and build around you at Full permission (not saved)
 * /steward resume &lt;group&gt; &lt;cardJob&gt; &lt;n&gt; &lt;budget&gt;  continue a paused group from an earlier dev build
 * </pre>
 */
public final class StewardCommands {

	private StewardCommands() {
	}

	public static void init() {
		CommandRegistrationCallback.EVENT.register((dispatcher, registry, env) -> dispatcher.register(Commands.literal("steward")
			.then(Commands.literal("status").executes(ctx -> {
				ArchitectGateway.Status st = ArchitectGateway.check();
				ctx.getSource().sendSuccess(() -> Component.literal("Steward: " + st.summary()), false);
				if (st.ok()) {
					boolean up = ArchitectApi.get().jobs().available();
					ctx.getSource().sendSuccess(() -> Component.literal("Claude link: " + (up ? "up" : "not available")), false);
					String mode = WorldMode.survival(ctx.getSource().getServer()).map(b -> b ? "survival" : "creative").orElse("unknown");
					ctx.getSource().sendSuccess(() -> Component.literal("World mode (Architect toggle): " + mode), false);
				}
				return st.ok() ? 1 : 0;
			}))
			.then(Commands.literal("survey").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).executes(ctx -> {
				CommandSourceStack src = ctx.getSource();
				var p = src.getPlayerOrException();
				int cx = p.blockPosition().getX(), cz = p.blockPosition().getZ();
				int rad = dev.larattalabs.steward.service.Settlements.DEFAULT_RADIUS;
				var area = new net.minecraft.world.level.levelgen.structure.BoundingBox(cx - rad, src.getLevel().getMinY(), cz - rad, cx + rad, src.getLevel().getMaxY(), cz + rad);
				ArchitectApi.get().survey().sample(src.getLevel(), area, 1, dev.larattalabs.architect.api.LoadPolicy.LOADED_ONLY).whenComplete((sm, err) -> {
					if (err != null) { src.sendFailure(Component.literal("survey failed: " + err.getMessage())); return; }
					var g = dev.larattalabs.steward.layout.TerrainGrid.fromSample(sm);
					var specs = java.util.List.of(new dev.larattalabs.steward.layout.VillageLayout.LotSpec("a", "house", 14, 13), new dev.larattalabs.steward.layout.VillageLayout.LotSpec("b", "house", 14, 13),
						new dev.larattalabs.steward.layout.VillageLayout.LotSpec("c", "house", 14, 13), new dev.larattalabs.steward.layout.VillageLayout.LotSpec("d", "house", 14, 13));
					var claim = new dev.larattalabs.steward.model.Claim("d", cx, cz, rad, src.getLevel().getMinY(), src.getLevel().getMaxY());
					int fit = dev.larattalabs.steward.layout.VillageLayout.plan(claim, g, specs, dev.larattalabs.steward.layout.VillageLayout.Rules.defaults()).lots().size();
					Steward.LOGGER.info("survey at {},{}: trees {}, missing {}, 4 test lots fit: {}", cx, cz, sm.tree().cardinality(), sm.missing().cardinality(), fit);
					src.sendSuccess(() -> Component.literal("survey at " + cx + "," + cz + ": trees " + sm.tree().cardinality() + ", missing " + sm.missing().cardinality() + ", 4 test lots fit: " + fit), false);
				});
				return 1;
			}))
			.then(Commands.literal("claim").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).executes(ctx -> {
				var p = ctx.getSource().getPlayerOrException();
				return dev.larattalabs.steward.item.FoundingStone.claim(p, ctx.getSource().getLevel(), p.blockPosition().below()) ? 1 : 0;
			}))
			.then(Commands.literal("settlements").executes(ctx -> {
				var all = dev.larattalabs.steward.service.Settlements.store().all();
				if (all.isEmpty()) ctx.getSource().sendSuccess(() -> Component.literal("No settlements yet. Right-click a block with a Founding Stone. Craft one at a crafting table from five stone bricks, a book and a gold ingot (it shows in the recipe book once you hold a book); in creative it is in the Tools tab."), false);
				for (var s : all) ctx.getSource().sendSuccess(() -> Component.literal(s.id() + "  " + s.name() + "  at " + s.claim().centerX() + "," + s.claim().centerZ() + "  " + (s.described() ? s.card().site().text() + " / " + s.card().style().text() : "(not described)")), false);
				return all.size();
			}))
			.then(Commands.literal("describe").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("text", StringArgumentType.greedyString()).executes(ctx ->
				answer(ctx.getSource(), Actions.describe(ctx.getSource().getPlayerOrException(), StringArgumentType.getString(ctx, "id"), StringArgumentType.getString(ctx, "text")))))))
			.then(Commands.literal("start").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("buildings", IntegerArgumentType.integer(Actions.MIN_BUILDINGS,
				Actions.MAX_BUILDINGS)).then(Commands.argument("budget", DoubleArgumentType.doubleArg(Actions.MIN_BUDGET, Actions.MAX_BUDGET)).executes(ctx ->
					answer(ctx.getSource(), Actions.start(ctx.getSource().getPlayerOrException(), StringArgumentType.getString(ctx, "id"), IntegerArgumentType.getInteger(ctx, "buildings"),
						DoubleArgumentType.getDouble(ctx, "budget"))))))))
			.then(Commands.literal("approve").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "approve", "", "", 0))))
			.then(Commands.literal("redirect").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("lot", StringArgumentType.word())
				.then(Commands.argument("notes", StringArgumentType.greedyString()).executes(ctx -> decide(ctx, "redirect", StringArgumentType.getString(ctx, "lot"),
					StringArgumentType.getString(ctx, "notes"), 0))))))
			.then(Commands.literal("raise").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("budget", DoubleArgumentType.doubleArg(Actions.MIN_BUDGET,
				Actions.MAX_RAISE)).executes(ctx -> decide(ctx, "raise", "", "", DoubleArgumentType.getDouble(ctx, "budget"))))))
			.then(Commands.literal("cancel").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "cancel", "", "", 0))))
			.then(Commands.literal("updates").executes(ctx -> answer(ctx.getSource(), Actions.lookForUpdates(ctx.getSource().getPlayerOrException()))))
			.then(Commands.literal("check").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
				// the steward looks over the land (docs/LAND.md): a look, open to everyone (the console too), $0; the Claim tab's button takes the same path
				var src = ctx.getSource();
				var player = src.getPlayer();
				// the answer comes later: to the player's chat (the command's own source may be gone by then)
				return answer(src, Actions.landCheck(src.getServer(), StringArgumentType.getString(ctx, "id"), line -> {
					if (player != null) player.sendSystemMessage(Component.literal(line));
					else src.sendSuccess(() -> Component.literal(line), false);
				}));
			}).then(Commands.literal("dismiss").executes(ctx -> decide(ctx, "land_dismiss", "", "", 0)))))
			// (slice DRS) a stuck build after an unclean stop: open to everyone, an operator only repairs (anyone else is told an operator can), the op the actor
			.then(Commands.literal("repair").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> repair(ctx, false))
				.then(Commands.literal("confirm").executes(ctx -> repair(ctx, true)))))
			.then(Commands.literal("expand").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "expand", "", "", 0))))
			.then(Commands.literal("view").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "settlement", "", "", 0))
				.then(Commands.argument("site", StringArgumentType.word()).executes(ctx -> decide(ctx, "building", StringArgumentType.getString(ctx, "site"), "", 0)))))
			.then(Commands.literal("show").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "show", "", "", 0))))
			.then(Commands.literal("hide").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "hide", "", "", 0))))
			.then(Commands.literal("proposals").then(Commands.argument("id", StringArgumentType.word()).then(Commands.literal("decline").then(Commands.argument("key",
				StringArgumentType.word()).executes(ctx -> decide(ctx, "proposal_decline", StringArgumentType.getString(ctx, "key"), "", 0)))).then(Commands.literal("accept")
				.then(Commands.argument("key", StringArgumentType.word()).executes(ctx -> decide(ctx, "proposal_accept", StringArgumentType.getString(ctx, "key"), "", 0))))))
			.then(Commands.literal("update").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("site",
				StringArgumentType.word()).executes(ctx -> decide(ctx, "update_apply", StringArgumentType.getString(ctx, "site"), "", 0)))))
			.then(Commands.literal("revert").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("site", StringArgumentType.word())
				.then(Commands.argument("version", IntegerArgumentType.integer(1)).executes(ctx -> decide(ctx, "revert", StringArgumentType.getString(ctx, "site"), "",
					IntegerArgumentType.getInteger(ctx, "version")))))))
			.then(Commands.literal("talk").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("words",
				StringArgumentType.greedyString()).executes(ctx -> decide(ctx, "talk", "", StringArgumentType.getString(ctx, "words"), 0)))))
			.then(Commands.literal("district").then(Commands.argument("id", StringArgumentType.word()).then(Commands.literal("found").then(Commands.argument("way",
				StringArgumentType.word()).executes(ctx -> decide(ctx, "district_found", StringArgumentType.getString(ctx, "way"), "", 0)).then(Commands.argument("name",
				StringArgumentType.greedyString()).executes(ctx -> decide(ctx, "district_found", StringArgumentType.getString(ctx, "way"), StringArgumentType.getString(ctx, "name"), 0)))))
				// a quarter (along a boundary, or an outpost), offered in the inbox: /steward district <id> quarter <way|auto> along shore | outpost
				.then(Commands.literal("quarter").then(Commands.argument("way", StringArgumentType.word()).then(Commands.argument("what", StringArgumentType.greedyString())
					.executes(ctx -> decide(ctx, "district_quarter", StringArgumentType.getString(ctx, "way"), StringArgumentType.getString(ctx, "what"), 0)))))))
			.then(Commands.literal("builds").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "builds", "", "", 0))
				.then(Commands.literal("claim").then(Commands.argument("reach", IntegerArgumentType.integer(1, 15)).executes(ctx -> decide(ctx, "build_claim", "", "",
					IntegerArgumentType.getInteger(ctx, "reach"))))).then(Commands.literal("release").then(Commands.argument("build", StringArgumentType.word())
						.executes(ctx -> decide(ctx, "build_release", StringArgumentType.getString(ctx, "build"), "", 0))))
				.then(Commands.literal("adopt").then(Commands.argument("build", StringArgumentType.word())
					.executes(ctx -> decide(ctx, "build_adopt", StringArgumentType.getString(ctx, "build"), "", 0))))))
			.then(Commands.literal("stockpile").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> decide(ctx, "stockpile", "", "", 0))
				.then(Commands.literal("add").executes(ctx -> decide(ctx, "stockpile_add", "", "", 0)))))
			.then(Commands.literal("protect").then(Commands.argument("id", StringArgumentType.word()).then(Commands.literal("here").then(Commands.argument("reach",
				com.mojang.brigadier.arguments.IntegerArgumentType.integer(1, 64)).executes(ctx -> decide(ctx, "protect", "", "", com.mojang.brigadier.arguments.IntegerArgumentType.getInteger(ctx, "reach")))
				.then(Commands.argument("label", StringArgumentType.greedyString()).executes(ctx -> decide(ctx, "protect", "", StringArgumentType.getString(ctx, "label"),
					com.mojang.brigadier.arguments.IntegerArgumentType.getInteger(ctx, "reach")))))).then(Commands.literal("clear").then(Commands.argument("area",
				StringArgumentType.word()).executes(ctx -> decide(ctx, "unprotect", StringArgumentType.getString(ctx, "area"), "", 0))))))
			.then(Commands.literal("dev").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).then(Commands.literal("describe").then(Commands.argument("id",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): a fixed sample card, without the Claude call a description makes
					if (!host(ctx.getSource())) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					if (SettlementRunner.busy(id)) { ctx.getSource().sendFailure(Component.literal(id + " is being built.")); return 0; }
					var card = dev.larattalabs.steward.model.ConceptCard.parse(com.google.gson.JsonParser.parseString(SAMPLE_CARD).getAsJsonObject());
					var r = dev.larattalabs.steward.service.Settlements.describe(id, card, System.currentTimeMillis(),
						dev.larattalabs.steward.gateway.WorldMode.survival(ctx.getSource().getServer()).orElse(false));
					ctx.getSource().sendSuccess(() -> Component.literal(r.ok() ? "described " + id : r.error()), false);
					return r.ok() ? 1 : 0;
				}))).then(Commands.literal("ghost").then(Commands.argument("entry",
				StringArgumentType.word()).then(Commands.argument("label", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check): a labelled massing-style ghost of a library entry 12 blocks north of the player ("" label clears it)
					var p = ctx.getSource().getPlayerOrException();
					var at = p.blockPosition().relative(net.minecraft.core.Direction.NORTH, 12);
					String label = StringArgumentType.getString(ctx, "label");
					var layers = "-".equals(label) ? java.util.List.<dev.larattalabs.steward.net.StewardNet.Layer>of() : java.util.List.of(new dev.larattalabs.steward.net.StewardNet.Layer(
						StringArgumentType.getString(ctx, "entry"), at.getX(), at.getY(), at.getZ(), "NONE", "MASSING", label, at.getX() + 4, at.getY() + 12, at.getZ() + 4));
					net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.ShowLayers("steward_mc:dev_ghost", layers));
					return 1;
				})))).then(Commands.literal("layout").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("which", StringArgumentType.word())
				.executes(ctx -> {
					// dev (the e2e check): which layout this settlement's builds take: "legacy" (Steward's own) or "village" (Architect's flat village when it applies)
					if (!host(ctx.getSource())) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					// "village": the flat village without the settlement's composed plan; "plan" (or anything else): its plan when it has one (plan v1)
					String which = StringArgumentType.getString(ctx, "which");
					// "legacy_ns": Steward's own layout with its street laid north-south (the e2e check of a north-south street town)
					boolean legacy = "legacy".equals(which) || "legacy_ns".equals(which);
					dev.larattalabs.steward.gateway.VPlan.legacy(id, legacy);
					dev.larattalabs.steward.gateway.VPlan.northSouthStreet(id, "legacy_ns".equals(which));
					dev.larattalabs.steward.gateway.PPlan.villageOnly(id, "village".equals(which));
					// kept over a restart (the e2e's restarts mid-build): a street town stays one
					dev.larattalabs.steward.gateway.DevLayouts.save();
					ctx.getSource().sendSuccess(() -> Component.literal(id + " layout: " + (legacy ? "Steward's own" + ("legacy_ns".equals(which) ? ", its street north-south" : "") : "village".equals(which)
						? "Architect's flat village when it applies" : "its plan, else Architect's flat village, when it applies")), false);
					return 1;
				})))).then(Commands.literal("offer_parts").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): offer the settlement's waiting parts that Architect can build now, as a world's start does
					if (!host(ctx.getSource())) return 0;
					var said = dev.larattalabs.steward.service.PendingOffers.notice(ctx.getSource().getServer(), StringArgumentType.getString(ctx, "id"));
					ctx.getSource().sendSuccess(() -> Component.literal("offered " + said.size() + (said.isEmpty() ? "" : ": " + String.join("; ", said))), false);
					return 1;
				}))).then(Commands.literal("pend").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("block", StringArgumentType.word())
				.then(Commands.argument("part", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check): a part kept as waiting for "block" (a plan kept before that block shipped), added to the settlement's kept plan
					if (!host(ctx.getSource())) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					String said = dev.larattalabs.steward.service.PlanStore.pend(id, StringArgumentType.getString(ctx, "block"), StringArgumentType.getString(ctx, "part"));
					ctx.getSource().sendSuccess(() -> Component.literal(said), false);
					return 1;
				}))))).then(Commands.literal("plan_lot").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("zone", StringArgumentType.word())
				.then(Commands.argument("lot", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check, slice PV1): a lot added to a zone of the settlement's kept plan, as one left out of its first build
					if (!host(ctx.getSource())) return 0;
					String said = dev.larattalabs.steward.service.PlanStore.addLot(StringArgumentType.getString(ctx, "id"), StringArgumentType.getString(ctx, "zone"),
						StringArgumentType.getString(ctx, "lot"));
					ctx.getSource().sendSuccess(() -> Component.literal(said), false);
					return 1;
				}))))).then(Commands.literal("plan_district").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("zone", StringArgumentType.word())
				.then(Commands.argument("district", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check, slice PD): a D1 district added to the settlement's kept plan, as one its founding didn't build
					if (!host(ctx.getSource())) return 0;
					String said = dev.larattalabs.steward.service.PlanStore.addDistrict(StringArgumentType.getString(ctx, "id"), StringArgumentType.getString(ctx, "zone"),
						StringArgumentType.getString(ctx, "district"));
					ctx.getSource().sendSuccess(() -> Component.literal(said), false);
					return 1;
				}))))).then(Commands.literal("module").then(Commands.argument("label", StringArgumentType.word()).then(Commands.argument("request", StringArgumentType.greedyString())
				.executes(ctx -> {
					// dev (tools/module-catalog.mjs): the module catalog's gate and installs on a catalog directory; the answer written to
					// <gameDir>/steward-modules/<label>.json and logged "module dev <label> ..."
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label");
					if (!label.matches("[a-z0-9_]{1,64}")) { src.sendFailure(Component.literal("a label is a-z, 0-9 and _")); return 0; }
					var req = com.google.gson.JsonParser.parseString(StringArgumentType.getString(ctx, "request")).getAsJsonObject();
					dev.larattalabs.steward.module.ModuleDev.run(src.getServer(), label, req);
					src.sendSuccess(() -> Component.literal("module " + label), false);
					return 1;
				})))).then(Commands.literal("cap_short").then(Commands.argument("item", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check, QD-2): the next module realise from materials sends this item's maxBill as 0 (once), so Architect refuses it at
					// put-down (BILL_CAP); "none" clears it
					if (!host(ctx.getSource())) return 0;
					String item = StringArgumentType.getString(ctx, "item").strip();
					dev.larattalabs.steward.service.SettlementRunner.devCapShort("none".equals(item) ? null : item);
					ctx.getSource().sendSuccess(() -> Component.literal("cap_short " + item), false);
					return 1;
				}))).then(Commands.literal("checks").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check, B092-LEFT-2): how many plan checks (Composer.check) settlement <id> entered since the game started:
					// "checks <id> <n>"; a development environment only
					if (!host(ctx.getSource())) return 0;
					if (!dev.larattalabs.steward.module.ModuleDev.allowed()) { ctx.getSource().sendFailure(Component.literal("checks are counted only in a development environment")); return 0; }
					String id = StringArgumentType.getString(ctx, "id");
					int n = dev.larattalabs.steward.service.Composer.devChecks(id);
					ctx.getSource().sendSuccess(() -> Component.literal("checks " + id + " " + n), false);
					return 1;
				}))).then(Commands.literal("modules").then(Commands.argument("request", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check, slice M3): offer modules from a catalog directory ({dir, id, measuring?, bounds?}; {} the live catalog again)
					if (!host(ctx.getSource())) return 0;
					var req = com.google.gson.JsonParser.parseString(StringArgumentType.getString(ctx, "request")).getAsJsonObject();
					String said = dev.larattalabs.steward.service.ModuleOffers.dev(req);
					ctx.getSource().sendSuccess(() -> Component.literal(said), false);
					return 1;
				}))).then(Commands.literal("check_plan").then(Commands.argument("label", StringArgumentType.word()).then(Commands.argument("plan", StringArgumentType.greedyString())
				.executes(ctx -> {
					// dev (the e2e check): Architect's plan check on a plan/0 plan round the player; the summary logged as "plan check <label> {...}"
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label");
					var plan = com.google.gson.JsonParser.parseString(StringArgumentType.getString(ctx, "plan")).getAsJsonObject();
					dev.larattalabs.steward.service.PlanChecks.check(src.getPlayerOrException(), label, plan).whenComplete((o, err) -> src.getServer().execute(() ->
						Steward.LOGGER.info("plan check {} {}", label, err != null ? "{\"error\":" + com.google.gson.JsonParser.parseString(new com.google.gson.Gson().toJson(String.valueOf(err))) + "}" : o)));
					src.sendSuccess(() -> Component.literal("checking " + label), false);
					return 1;
				})))).then(Commands.literal("realise_plan").then(Commands.argument("label", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): realises the last approved check under this label, every lot the e2e's test design; "plan realised <label> <region>"
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label");
					dev.larattalabs.steward.service.PlanChecks.realise(src.getPlayerOrException(), label, "e2e_stub").whenComplete((id, err) -> src.getServer().execute(() ->
						Steward.LOGGER.info("plan realised {} {}", label, err != null ? "error " + err : id)));
					src.sendSuccess(() -> Component.literal("realising " + label), false);
					return 1;
				}))).then(Commands.literal("unrealise_plan").then(Commands.argument("label", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): takes up what realise_plan placed; "plan unrealised <label> true|false|error"
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label");
					dev.larattalabs.steward.service.PlanChecks.unrealise(label).whenComplete((ok, err) -> src.getServer().execute(() ->
						Steward.LOGGER.info("plan unrealised {} {}", label, err != null ? "error " + err : ok)));
					return 1;
				}))).then(Commands.literal("record_plan").then(Commands.argument("label", StringArgumentType.word()).then(Commands.argument("cap", com.mojang.brigadier.arguments.DoubleArgumentType.doubleArg(0.01, 1.0)).then(Commands.argument("card", StringArgumentType.greedyString())
				.executes(ctx -> {
					// dev (tools/record-plans.mjs, a paid run Noah approved): Architect's composer on a recorded card (JSON); its answer written to
					// <gameDir>/steward-cards/<label>.plan.json. No land (the cards were recorded without one); the anchors a town has before its street
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label"), card = StringArgumentType.getString(ctx, "card");
					if (!label.matches("[a-z0-9_]{1,64}")) { src.sendFailure(Component.literal("a label is a-z, 0-9 and _")); return 0; }
					var out = src.getServer().getServerDirectory().resolve("steward-cards").resolve(label + ".plan.json");
					// (CA) through Architect's composer, as a settlement's plan is: over a claim of RECORD_RADIUS round the player in the Overworld, the
					// player's cell as both anchors; the answer {plan, waits, summary} as before, with Architect's outcome, rounds and stop
					var p = src.getPlayer();
					if (p == null || p.level().dimension() != net.minecraft.world.level.Level.OVERWORLD) { src.sendFailure(Component.literal("record_plan needs a player in the Overworld")); return 0; }
					dev.larattalabs.steward.service.Composer.record(src.getServer(), label, card, p.blockPosition(), com.mojang.brigadier.arguments.DoubleArgumentType.getDouble(ctx, "cap"), out);
					src.sendSuccess(() -> Component.literal("composing " + label), false);
					return 1;
				}))))).then(Commands.literal("record_card").then(Commands.argument("label", StringArgumentType.word()).then(Commands.argument("text", StringArgumentType.greedyString())
				.executes(ctx -> {
					// dev (tools/record-cards.mjs, a paid run Noah approved): the card job on these words, its card written to <gameDir>/steward-cards/<label>.json
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String label = StringArgumentType.getString(ctx, "label"), text = StringArgumentType.getString(ctx, "text");
					if (!label.matches("[a-z0-9_]{1,64}")) { src.sendFailure(Component.literal("a label is a-z, 0-9 and _")); return 0; }
					boolean survival = WorldMode.survival(src.getServer()).orElse(false);
					var out = src.getServer().getServerDirectory().resolve("steward-cards").resolve(label + ".json");
					service().submit(text, Map.of(), new ConceptCardJob.Settings(survival, survival ? "supplied" : "patron", dev.larattalabs.steward.service.Settlements.DEFAULT_RADIUS), null)
						.whenComplete((r, err) -> {
							var o = new com.google.gson.JsonObject();
							o.addProperty("prompt", text);
							if (err != null) o.addProperty("error", String.valueOf(err.getMessage()));
							else if (!r.ok()) o.addProperty("error", r.error());
							else {
								o.add("card", com.google.gson.JsonParser.parseString(dev.larattalabs.steward.service.Actions.cardJson(r.card())));
								o.addProperty("usd", r.cost().usd());
							}
							try {
								java.nio.file.Files.createDirectories(out.getParent());
								java.nio.file.Files.writeString(out, new com.google.gson.GsonBuilder().setPrettyPrinting().serializeNulls().create().toJson(o));
							} catch (java.io.IOException e) {
								Steward.LOGGER.warn("record_card {}: {}", label, e.toString());
							}
							Steward.LOGGER.info("record_card {}: {}", label, o.has("error") ? o.get("error").getAsString() : String.format("$%.4f", r.cost().usd()));
						});
					src.sendSuccess(() -> Component.literal("recording " + label), false);
					return 1;
				})))).then(Commands.literal("stockpile").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): the settlement's stockpile ledger as JSON, one line: "stockpile <id> {...}" or "stockpile <id> none"
					if (!host(ctx.getSource())) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					var s = dev.larattalabs.steward.service.Settlements.store().get(id);
					var server = ctx.getSource().getServer();
					String json = s.flatMap(x -> dev.larattalabs.steward.service.Stockpiles.of(server, x).map(sp -> dev.larattalabs.steward.service.Stockpiles.json(server, x, sp).toString()))
						.orElse("none");
					ctx.getSource().sendSuccess(() -> Component.literal("stockpile " + id + " " + json), false);
					return 1;
				}))).then(Commands.literal("v_spike").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("step", StringArgumentType.word())
				.executes(ctx -> {
					// dev (a spike, 2026-10-11): Architect's flat village on this settlement: plan, realise (every lot the e2e test entry), dump
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					var p = src.getPlayerOrException();
					if ("remove".equals(StringArgumentType.getString(ctx, "step"))) {
						dev.larattalabs.steward.service.VSpike.removeAll(p, m -> p.sendSystemMessage(Component.literal(m)));
						return 1;
					}
					var s = dev.larattalabs.steward.service.Settlements.store().get(StringArgumentType.getString(ctx, "id"));
					if (s.isEmpty() || !s.get().described()) { src.sendFailure(Component.literal("a described settlement")); return 0; }
					java.util.function.Consumer<String> say = m -> p.sendSystemMessage(Component.literal(m));
					switch (StringArgumentType.getString(ctx, "step")) {
						case "plan" -> dev.larattalabs.steward.service.VSpike.plan(p, s.get(), 7, say);
						case "realise" -> dev.larattalabs.steward.service.VSpike.realise(p, s.get(), "e2e_stub", say);
						default -> dev.larattalabs.steward.service.VSpike.dump(p, s.get(), say);
					}
					return 1;
				})))).then(Commands.literal("use").then(Commands.argument("pos", net.minecraft.commands.arguments.coordinates.BlockPosArgument.blockPos()).executes(ctx -> {
					// dev (the e2e check): the player right-clicks the block at pos, server side (when the client's click misses its aim)
					if (!host(ctx.getSource())) return 0;
					var p = ctx.getSource().getPlayerOrException();
					var pos = net.minecraft.commands.arguments.coordinates.BlockPosArgument.getLoadedBlockPos(ctx, "pos");
					var hit = new net.minecraft.world.phys.BlockHitResult(net.minecraft.world.phys.Vec3.atCenterOf(pos), net.minecraft.core.Direction.SOUTH, pos, false);
					var r = p.level().getBlockState(pos).useWithoutItem(p.level(), p, hit);
					ctx.getSource().sendSuccess(() -> Component.literal("used " + pos.toShortString() + ": " + r), false);
					return 1;
				}))).then(Commands.literal("sim_answer").then(Commands.argument("kind", StringArgumentType.word()).then(Commands.argument("json",
				StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the stub e2e check): the answer Architect's sim helper gives jobs of this kind (card, talk); "-" clears it
					if (!host(ctx.getSource())) return 0;
					String kind = StringArgumentType.getString(ctx, "kind"), json = StringArgumentType.getString(ctx, "json");
					dev.larattalabs.steward.gateway.SimAnswers.set(kind, "-".equals(json) ? null : com.google.gson.JsonParser.parseString(json));
					ctx.getSource().sendSuccess(() -> Component.literal("sim answer for " + kind + ("-".equals(json) ? " cleared" : " set")), false);
					return 1;
				})))).then(Commands.literal("talk_answer").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("json",
				StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check): act on a made-up talk answer, as if the talk job had returned it (no Claude)
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					if (dev.larattalabs.steward.service.Settlements.store().get(id).isEmpty()) { src.sendFailure(Component.literal("No such settlement: " + id)); return 0; }
					// an answer, or a talk fixture ({said, answer}: what was said reaches the land's reading, as Claude's answer would with the player's words)
					var json = com.google.gson.JsonParser.parseString(StringArgumentType.getString(ctx, "json")).getAsJsonObject();
					String said = json.has("answer") && json.has("said") ? json.get("said").getAsString() : "(dev)";
					var a = dev.larattalabs.steward.model.TalkAnswer.parse(json.has("answer") ? json.getAsJsonObject("answer") : json);
					dev.larattalabs.steward.service.Talk.act(src.getServer(), src.getPlayerOrException().getUUID(), id, said, a);
					return 1;
				})))).then(Commands.literal("proposal_room").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): the proposal cooldown cleared, so the next minute's pass has room (modules come first in it); nothing else changes
					if (!host(ctx.getSource())) return 0;
					String id = StringArgumentType.getString(ctx, "id");
					var st = dev.larattalabs.steward.service.Settlements.store().get(id);
					if (st.isEmpty()) { ctx.getSource().sendFailure(Component.literal("No such settlement: " + id)); return 0; }
					var ps = st.get().proposals();
					boolean ok = dev.larattalabs.steward.service.Settlements.proposals(id,
						new dev.larattalabs.steward.model.Settlement.Proposals(ps.open(), ps.declined(), ps.accepted(), 0L)).ok();
					ctx.getSource().sendSuccess(() -> Component.literal(ok ? "proposal room " + id : "proposal room not saved " + id), false);
					return ok ? 1 : 0;
				}))).then(Commands.literal("propose_district").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("way",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): a district proposal now, to accept like any other
					if (!host(ctx.getSource())) return 0;
					// "leftout": the steward's own district for the buildings the card left out (slice DP), its side chosen from the land
					String way = StringArgumentType.getString(ctx, "way");
					// "plan" (slice PD): the town's plan's unbuilt district, now rather than at the next minute's reading
					String r = "plan".equalsIgnoreCase(way) ? dev.larattalabs.steward.service.Proposals.proposePlan(ctx.getSource().getServer(),
						ctx.getSource().getPlayerOrException().getUUID(), StringArgumentType.getString(ctx, "id"))
						: "leftout".equalsIgnoreCase(way) ? dev.larattalabs.steward.service.Proposals.proposeLeftOut(ctx.getSource().getServer(),
						ctx.getSource().getPlayerOrException().getUUID(), StringArgumentType.getString(ctx, "id"))
						: dev.larattalabs.steward.service.Proposals.proposeDistrict(StringArgumentType.getString(ctx, "id"), way.toUpperCase(java.util.Locale.ROOT), System.currentTimeMillis());
					ctx.getSource().sendSuccess(() -> Component.literal(r), false);
					return 1;
				})))).then(Commands.literal("site").then(Commands.argument("site",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): whether a site stands, as Architect's API has it (roads included), and (slice SD2) its box
					String site = StringArgumentType.getString(ctx, "site");
					var v = ArchitectApi.get().sites(ctx.getSource().getServer()).get(site);
					ctx.getSource().sendSuccess(() -> Component.literal(v.map(x -> "site " + site + " stands (" + x.kind() + ") box " + x.box().minX() + " " + x.box().minY() + " "
						+ x.box().minZ() + " " + x.box().maxX() + " " + x.box().maxY() + " " + x.box().maxZ()).orElse("site " + site + " is gone")), false);
					return 1;
				}))).then(Commands.literal("site_module").then(Commands.argument("site",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check, slice M3): a site's module identity (its lot ext steward_mc:module) and the entry it was placed from
					String site = StringArgumentType.getString(ctx, "site");
					var v = ArchitectApi.get().sites(ctx.getSource().getServer()).get(site);
					var ref = v.map(x -> dev.larattalabs.steward.module.ModuleRef.of(x.ext())).orElse(null);
					ctx.getSource().sendSuccess(() -> Component.literal(v.isEmpty() ? "site " + site + " is gone" : "site " + site + " module "
						+ (ref == null ? "none" : ref.key() + " " + ref.programSha().substring(0, 12) + " " + ref.params()) + " blueprint " + v.get().blueprintId()), false);
					return 1;
				}))).then(Commands.literal("solid").then(Commands.argument("site",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check, docs/LAND.md): up to 4 solid cells of a site's box, the highest in its middle columns: "solid x,y,z x,y,z ..."
					String site = StringArgumentType.getString(ctx, "site");
					var v = ArchitectApi.get().sites(ctx.getSource().getServer()).get(site);
					if (v.isEmpty()) { ctx.getSource().sendFailure(Component.literal("site " + site + " is gone")); return 0; }
					var level = ctx.getSource().getServer().getLevel(v.get().dimension());
					var b = v.get().box();
					StringBuilder out = new StringBuilder("solid");
					int cx = (b.minX() + b.maxX()) / 2, cz = (b.minZ() + b.maxZ()) / 2, n = 0;
					for (int dx = 0; dx <= 1 && n < 4; dx++) for (int dz = 0; dz <= 1 && n < 4; dz++) {
						for (int y = b.maxY(); y > b.minY(); y--) {
							var pos = new net.minecraft.core.BlockPos(cx + dx, y, cz + dz);
							var st = level.getBlockState(pos);
							if (!st.isAir() && st.getFluidState().isEmpty() && !st.is(net.minecraft.tags.BlockTags.LEAVES)) {
								out.append(' ').append(pos.getX()).append(',').append(pos.getY()).append(',').append(pos.getZ());
								n++;
								break;
							}
						}
					}
					ctx.getSource().sendSuccess(() -> Component.literal(out.toString()), false);
					return 1;
				}))).then(Commands.literal("permission").then(Commands.argument("id", StringArgumentType.word()).then(Commands.argument("level",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): a settlement's permission level (the settlement screen sets it in play)
					var p = dev.larattalabs.steward.model.Permission.valueOf(StringArgumentType.getString(ctx, "level").toUpperCase(java.util.Locale.ROOT));
					var r = dev.larattalabs.steward.service.Settlements.permission(StringArgumentType.getString(ctx, "id"), p, System.currentTimeMillis());
					ctx.getSource().sendSuccess(() -> Component.literal(r.ok() ? "permission " + p : "permission not set: " + r.error()), false);
					return 1;
				})))).then(Commands.literal("copies").then(Commands.argument("id",
				StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check, docs/FOLLOW.md): the settlement's buildings that are copies, one line each: "copy <site> <entry> v<n> of <source entry>
					// at <source site>"; then "copies: <n>"
					String id = StringArgumentType.getString(ctx, "id");
					var s = dev.larattalabs.steward.service.Settlements.store().get(id);
					if (s.isEmpty()) { ctx.getSource().sendFailure(Component.literal("No such settlement: " + id)); return 0; }
					var all = ArchitectApi.get().sites(ctx.getSource().getServer()).list(s.get().owner()).stream().filter(v -> "building".equals(v.kind()) && v.blueprintId() != null).toList();
					StringBuilder b = new StringBuilder();
					int n = 0;
					for (var v : all) {
						var d = ArchitectApi.get().library().get(v.blueprintId()).flatMap(e -> e.derivation())
							.filter(x -> x.kind() == dev.larattalabs.architect.api.Library.Derivation.Kind.COPY);
						if (d.isEmpty()) continue;
						String src = all.stream().filter(x -> d.get().source().equals(x.blueprintId())).map(x -> x.id()).findFirst().orElse("-");
						b.append("copy ").append(v.id()).append(' ').append(v.blueprintId()).append(" v").append(v.version()).append(" of ").append(d.get().source())
							.append(" v").append(d.get().sourceVersion()).append(" at ").append(src).append('\n');
						n++;
					}
					String out = b + "copies: " + n;
					ctx.getSource().sendSuccess(() -> Component.literal(out), false);
					return 1;
				}))).then(Commands.literal("say").then(Commands.argument("id",
				StringArgumentType.word()).then(Commands.argument("text", StringArgumentType.greedyString()).executes(ctx -> {
					// dev (the e2e check): the settlement's steward says a line (its speech bubble)
					dev.larattalabs.steward.service.StewardVoice.say(ctx.getSource().getServer(), StringArgumentType.getString(ctx, "id"), StringArgumentType.getString(ctx, "text"));
					return 1;
				})))).then(Commands.literal("place").then(Commands.argument("id",
				StringArgumentType.word()).then(Commands.argument("entry", StringArgumentType.word()).executes(ctx -> {
					// dev (the e2e check): place a library entry for a settlement 6 blocks in front of the player, as the settlement's owner, logged like a build
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					var p = src.getPlayerOrException();
					String id = StringArgumentType.getString(ctx, "id");
					var s = dev.larattalabs.steward.service.Settlements.store().get(id);
					if (s.isEmpty()) { src.sendFailure(Component.literal("No such settlement: " + id)); return 0; }
					com.google.gson.JsonObject ext = new com.google.gson.JsonObject();
					ext.addProperty("steward_mc:settlement", id);
					ext.addProperty("steward_mc:lot", "dev_1");
					ext.addProperty("steward_mc:role", "dev building");
					var at = p.blockPosition().relative(net.minecraft.core.Direction.SOUTH, 6);
					ArchitectApi.get().sites(src.getServer()).place(new dev.larattalabs.architect.api.PlaceRequest(StringArgumentType.getString(ctx, "entry"), src.getLevel(), at,
						net.minecraft.world.level.block.Rotation.NONE, dev.larattalabs.architect.api.Mode.INSTANT, s.get().owner(), ext, false, null)).whenComplete((r, err) -> {
							if (err != null || !r.placed()) {
								p.sendSystemMessage(Component.literal("dev place refused: " + (err != null ? err.getMessage() : r.refusals())));
								return;
							}
							String site = r.siteId().orElse("?");
							dev.larattalabs.steward.service.Settlements.log(id, new dev.larattalabs.steward.model.Settlement.LogEntry(System.currentTimeMillis(),
								dev.larattalabs.steward.model.Settlement.Kind.PROJECT_PLACED, "Placed 1 building (dev)", java.util.List.of(site)));
							p.sendSystemMessage(Component.literal("dev placed " + site));
						});
					return 1;
				})))))
			.then(Commands.literal("ui").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).then(Commands.argument("screen", StringArgumentType.word())
				.then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
					// dev: open a screen without the right-click (DevBridge cannot use entities)
					var p = ctx.getSource().getPlayerOrException();
					String id = StringArgumentType.getString(ctx, "id");
					var s = dev.larattalabs.steward.service.Settlements.store().get(id);
					switch (StringArgumentType.getString(ctx, "screen")) {
						case "inbox" -> {
							SettlementRunner.sendInbox(ctx.getSource().getServer(), p.getUUID());
							net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.OpenInbox(id));
						}
						case "describe" -> net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.OpenDescribe(id,
							s.map(x -> x.name()).orElse(id), ""));
						case "card" -> { if (s.isPresent() && s.get().described()) Actions.sendCard(p, s.get()); }
						case "talk" -> s.ifPresent(x -> net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.OpenTalk(x.id(), x.name())));
						case "open" -> s.ifPresent(x -> Actions.openFor(p, x));
						case "sample" -> {
							// a made-up inbox for screenshots: no build is touched, decisions from it come back as "nothing is being built"
							var lots = java.util.List.of(
								new dev.larattalabs.steward.inbox.InboxModel.Lot("tavern_1", "harbourmaster's hall", "approval", true, true, "14x13, 18 tall (stilts, common_room, lodging, roof, porch)"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("cabin_1", "fisher's stilt house", "approval", false, true, "10x9, 13 tall (stilts, hut, roof, chimney, porch)"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("tower_1", "lookout tower", "approval", false, true, "8x8, 21 tall (stilts, shaft, crown, roof)"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("shed_1", "drying rack shed", "massing", false, false, "11x9 lot"));
							var lots2 = java.util.List.of(
								new dev.larattalabs.steward.inbox.InboxModel.Lot("glassworks_1", "glassblowers' hall", "done", true, false, "18x15 lot"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("workshop_1", "glassblower's workshop", "done", false, false, "14x12 lot"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("workshop_2", "lantern maker's workshop", "detail", false, false, "14x12 lot"),
								new dev.larattalabs.steward.inbox.InboxModel.Lot("cottage_1", "artisan cottage", "detail", false, false, "11x9 lot"));
							var a1 = new dev.larattalabs.steward.inbox.InboxModel.Entry(id, "Stilt Swamp Fishing Village", "MASSINGS", "3 massings wait for you: approve them, or send one back with notes.",
								java.util.List.of("Buildings: 3 approval, 1 massing"), lots, 35, 3.12, 10);
							var a2 = new dev.larattalabs.steward.inbox.InboxModel.Entry(id + "_b", "Lantern Shore", "BUDGET", "Paused at 80% of the $30 budget. Raise it to at least $40 to go on.",
								java.util.List.of("Buildings: 2 done, 2 detail"), lots2, 30, 26.38, 40);
							// a build held by the usage limit, one that ended a moment ago, and waiting parts as their one row
							var a3 = new dev.larattalabs.steward.inbox.InboxModel.Entry(id + "_c", "Reed Hollow", "NONE", "Designing the buildings.",
								java.util.List.of("Buildings: 1 done, 3 massing"), lots2, 25, 6.40, 15, false, System.currentTimeMillis() + 3 * 3_600_000L);
							var a4 = new dev.larattalabs.steward.inbox.InboxModel.Entry(id + "_d", "Copper Ford", "DONE", "Built: every building stands.", java.util.List.of("Buildings: 4 done"),
								lots2.stream().map(l -> new dev.larattalabs.steward.inbox.InboxModel.Lot(l.id(), l.role(), "done", l.landmark(), false, l.detail())).toList(), 30, 21.75, 30);
							var parts = new dev.larattalabs.steward.inbox.InboxModel.Lot(dev.larattalabs.steward.inbox.InboxModel.PARTS_KEY, "Waiting parts (3)", "proposal", false, true,
								"about $1 each · the town wall, the north moat (being built), the rope bridge. Building fits one round Copper Ford as it stands; the rest wait their turn.");
							var a5 = dev.larattalabs.steward.inbox.InboxModel.proposals(id + "_d", "Copper Ford", java.util.List.of(parts));
							net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.Inbox(java.util.List.of(a1, a2, a3, a4, a5)));
							net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.OpenInbox(id));
						}
						case "sample-ideas" -> {
							// LUI: only ideas, nothing waiting, no screen: lab-ui's idle pill ("2 ideas for you · ...") for its picture
							var smoke = new dev.larattalabs.steward.inbox.InboxModel.Lot("smokehouse_1", "smokehouse", "proposal", false, true, "9x7 lot by the drying racks");
							var parts = new dev.larattalabs.steward.inbox.InboxModel.Lot(dev.larattalabs.steward.inbox.InboxModel.PARTS_KEY, "Waiting parts (2)", "proposal", false, true,
								"about $1 each · the town wall, the rope bridge.");
							net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.Inbox(java.util.List.of(
								dev.larattalabs.steward.inbox.InboxModel.proposals(id, "Stilt Swamp Fishing Village", java.util.List.of(smoke)),
								dev.larattalabs.steward.inbox.InboxModel.proposals(id + "_d", "Copper Ford", java.util.List.of(parts)))));
						}
						// LUI: an empty inbox, no screen (the HUD as it is with no Steward rows)
						case "sample-empty" -> net.fabricmc.fabric.api.networking.v1.ServerPlayNetworking.send(p, new dev.larattalabs.steward.net.StewardNet.Inbox(java.util.List.of()));
						default -> { ctx.getSource().sendFailure(Component.literal("inbox, describe, card, open, sample, sample-ideas or sample-empty")); return 0; }
					}
					return 1;
				}))))
			// (M4b) a storage hall's slot map, and the items of a waiting sorting-hall offer (MEASURE-M4 12.2, 12.4)
			.then(Commands.literal("hall").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> answer(ctx.getSource(),
				dev.larattalabs.steward.service.HallCommand.list(ctx.getSource().getServer(), StringArgumentType.getString(ctx, "id"))))
				.then(Commands.literal("items").then(Commands.argument("spec", StringArgumentType.greedyString()).executes(ctx -> answer(ctx.getSource(),
					dev.larattalabs.steward.service.HallCommand.items(ctx.getSource().getServer(), ctx.getSource().getPlayerOrException(), StringArgumentType.getString(ctx, "id"),
						StringArgumentType.getString(ctx, "spec"))))))))
			.then(Commands.literal("undo").then(Commands.argument("id", StringArgumentType.word()).executes(ctx -> {
				// the History tab's Undo takes the same path (Actions.decide "undo")
				CommandSourceStack src = ctx.getSource();
				String uid = StringArgumentType.getString(ctx, "id");
				// (slice A2L) a growth's take-up answers after the command returns (its refund line): logged as the runner's lines are, as well as said
				return answer(src, Actions.undo(src.getPlayerOrException(), uid, line -> {
					// (T4R-PIN fix round) logged in the said form (StewardVoice.said): the e2e reads it, as a dev bridge's command answer never reaches chat
					Steward.LOGGER.info("{}", dev.larattalabs.steward.service.StewardVoice.said(uid, line));
					src.sendSuccess(() -> Component.literal(line), false);
				}));
			})))
			.then(Commands.literal("resume").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).then(Commands.argument("group", StringArgumentType.word()).then(Commands.argument("card", StringArgumentType.word())
				.then(Commands.argument("buildings", IntegerArgumentType.integer(1, 12)).then(Commands.argument("budget", DoubleArgumentType.doubleArg(1, 200)).executes(ctx -> {
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					SettlementRunner runner = new SettlementRunner(src.getServer(), src.getLevel(), src.getPlayerOrException(), Permission.FULL, service(), 0);
					runner.resume(StringArgumentType.getString(ctx, "group"), StringArgumentType.getString(ctx, "card"), IntegerArgumentType.getInteger(ctx, "buildings"),
						DoubleArgumentType.getDouble(ctx, "budget"));
					return 1;
				}))))))
			.then(Commands.literal("build").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).then(Commands.argument("buildings", IntegerArgumentType.integer(1, 12)).then(Commands.argument("budget", DoubleArgumentType.doubleArg(1, 200))
				.then(Commands.argument("text", StringArgumentType.greedyString()).executes(ctx -> {
					CommandSourceStack src = ctx.getSource();
					if (!host(src)) return 0;
					var player = src.getPlayerOrException();
					int n = IntegerArgumentType.getInteger(ctx, "buildings");
					double budget = DoubleArgumentType.getDouble(ctx, "budget");
					SettlementRunner runner = new SettlementRunner(src.getServer(), src.getLevel(), player, Permission.FULL, service(), n >= 8 ? 2 : 0);
					runner.start(StringArgumentType.getString(ctx, "text"), n, budget);
					return 1;
				})))))
			.then(Commands.literal("card").requires(Commands.hasPermission(Commands.LEVEL_GAMEMASTERS)).then(Commands.argument("text", StringArgumentType.greedyString()).executes(ctx -> {
				CommandSourceStack src = ctx.getSource();
				if (!host(src)) return 0;
				String text = StringArgumentType.getString(ctx, "text");
				src.sendSuccess(() -> Component.literal("Interpreting your description..."), false);
				// the world's survival toggle, read (Architect API 1.2.0 Sites.survival())
				boolean survival = WorldMode.survival(src.getServer()).orElse(false);
				service().submit(text, Map.of(), new ConceptCardJob.Settings(survival, survival ? "supplied" : "patron", dev.larattalabs.steward.service.Settlements.DEFAULT_RADIUS), null).whenComplete((r, err) -> {
					// completes on the server thread (JOB_DONE), or immediately when refused
					Steward.LOGGER.info("concept card: {}", err != null ? "refused: " + err.getMessage() : r.ok() ? String.format("ok, $%.4f, %s", r.cost().usd(), r.card().name()) : "failed: " + r.error());
					if (err != null) {
						src.sendFailure(Component.literal(String.valueOf(err.getMessage() != null ? err.getMessage() : err)));
					} else if (!r.ok()) {
						src.sendFailure(Component.literal(r.error()));
					} else {
						for (String line : CardResult.lines(r.card(), r.cost())) src.sendSuccess(() -> Component.literal(line), false);
					}
				});
				return 1;
			})))));
	}

	/** The dev commands that spend are the host's too (a LAN guest may have command permission). */
	private static boolean host(CommandSourceStack src) throws com.mojang.brigadier.exceptions.CommandSyntaxException {
		String no = Actions.refusal(src.getPlayerOrException());
		if (no != null) src.sendFailure(Component.literal(no));
		return no == null;
	}

	/** The sample card of {@code /steward dev describe}: a small cottage hamlet (the program has no farm, so a farm can be proposed). */
	static final String SAMPLE_CARD = """
		{"name": "E2E Hamlet", "site": {"text": "a meadow by a stream", "terrain": "find", "size": "M"}, "style": {"text": "timber cottages with thatched roofs"},
		 "purpose": {"text": "a quiet hamlet"}, "constraints": {"density": "low"}, "interpretation": "a few cottages and a well",
		 "program": [{"role": "cottage", "type": "cottage", "count": 3, "footprint": "S", "landmark": false}]}
		""";

	private static int answer(CommandSourceStack src, Actions.Result r) {
		if (r.message().isEmpty()) return r.ok() ? 1 : 0;
		if (r.ok()) src.sendSuccess(() -> Component.literal(r.message()), false);
		else src.sendFailure(Component.literal(r.message()));
		return r.ok() ? 1 : 0;
	}

	private static int decide(com.mojang.brigadier.context.CommandContext<CommandSourceStack> ctx, String action, String lot, String text, double amount)
		throws com.mojang.brigadier.exceptions.CommandSyntaxException {
		return answer(ctx.getSource(), Actions.decide(ctx.getSource().getPlayerOrException(), StringArgumentType.getString(ctx, "id"), action, lot, text, amount));
	}

	private static int repair(com.mojang.brigadier.context.CommandContext<CommandSourceStack> ctx, boolean confirm) {
		var src = ctx.getSource();
		var player = src.getPlayer();
		boolean op = Commands.hasPermission(Commands.LEVEL_GAMEMASTERS).test(src);
		return answer(src, dev.larattalabs.steward.service.StuckSites.repair(src.getServer(), player, op, StringArgumentType.getString(ctx, "id"), confirm, line -> {
			if (player != null) player.sendSystemMessage(Component.literal(line));
			else src.sendSuccess(() -> Component.literal(line), false);
		}));
	}

	private static CardService service() {
		return Actions.cards();
	}
}
