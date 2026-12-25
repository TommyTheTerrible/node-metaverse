import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot } from '../Bot';
import { BotOptionFlags } from '../enums/BotOptionFlags';
import { Message } from '../enums/Message';
import type { NeighbourRegionEvent, RegionCrossedEvent } from '../events/NeighbourEvents';
import type { RegionArrivedEvent } from '../events/RegionArrivedEvent';
import { LoginParameters } from './LoginParameters';
import type { AgentThrottleMessage } from './messages/AgentThrottle';
import type { AgentUpdateMessage } from './messages/AgentUpdate';
import type { StandInSim } from '../../testing/StandInGrid.util';
import { StandInGrid } from '../../testing/StandInGrid.util';

const ROCK = 'aaaaaaaa-0000-4000-8000-000000000001';

describe('Neighbours', () =>
{
    let grid: StandInGrid;
    let home: StandInSim;
    let east: StandInSim;
    let north: StandInSim;
    let bot: Bot;
    let seen: string[];

    const until = async(what: () => boolean): Promise<void> => vi.waitFor(() =>
    {
        expect(what()).toBe(true);
    }, { timeout: 8000, interval: 10 });
    const near = (): string => (bot.neighbours?.regions ?? []).map((r) => r.regionName).sort().join(',');

    const move = (sim: StandInSim, position: [number, number, number]): void =>
    {
        const avatar = sim.objects.get(sim.avatarID)!;
        avatar.position = position;
        sim.sendObjects([avatar]);
    };

    const login = async(options = BotOptionFlags.Neighbours): Promise<void> =>
    {
        const params = new LoginParameters();
        params.firstName = 'Stand';
        params.lastName = 'In';
        params.password = 'none';
        params.start = 'last';
        params.url = grid.url + '/login';
        bot = new Bot(params, options);
        bot.clientEvents.onNeighbourRegion.subscribe((e: NeighbourRegionEvent) => seen.push(`${e.connected ? '+' : '-'}${e.region.regionName}`));
        await bot.login();
        await bot.connectToSim();
    };

    beforeEach(async() =>
    {
        if (process.env.LOUD === undefined) for (const method of ['log', 'warn', 'error'] as const)
        {
            vi.spyOn(console, method).mockImplementation(() => undefined);
        }
        seen = [];
        grid = new StandInGrid();
        await grid.start();
        home = await grid.addSim('Home', 1000, 1000);
        east = await grid.addSim('East', 1001, 1000);
        north = await grid.addSim('North', 1000, 1001);
        home.neighbours = [east, north];
        east.neighbours = [home];
        east.height = (x: number): number => 30 + x / 16;
        for (const sim of grid.sims)
        {
            sim.add({ id: 7, uuid: ROCK.replace(/.$/, String(grid.sims.indexOf(sim) + 1)), position: [10, 20, 30] });
        }
    });

    afterEach(async() =>
    {
        try
        {
            await bot.close();
        }
        catch
        {
            // Closed by the test
        }
        grid.close();
        vi.restoreAllMocks();
    });

    it('is known while off to the regions it is near, without telling of them', async() =>
    {
        const quiet = (): string => bot.neighbours!.quiet.map((r) => r.regionName).sort().join(',');
        await login();
        // In the middle of the region
        await new Promise((resolve) => setTimeout(resolve, 1300));
        expect([east.heard.length, north.heard.length, quiet()]).toEqual([0, 0, '']);
        move(home, [200, 128, 26]);
        await until(() => quiet() === 'East');
        expect([north.heard.length, east.child, near(), seen.length]).toEqual([0, false, '', 0]);
        move(home, [100, 250, 26]);
        await until(() => quiet() === 'East,North');
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        expect(seen.sort()).toEqual(['+East', '+North']);
        expect([east, north].map((sim) => sim.count(Message.UseCircuitCode))).toEqual([1, 1]);
    }, 10000);

    it('is no neighbour of the region it is in after a crossing with neighbours off', async() =>
    {
        await login();
        await until(() => home.count(Message.CompleteAgentMovement) === 1);
        await new Promise((resolve) => setTimeout(resolve, 100));
        home.handOver(east, [1, 128, 30]);
        await until(() => bot.currentRegion.regionName === 'East');
        bot.neighbours?.setOn(true);
        await until(() => near() === 'Home,North');
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(near()).toBe('Home,North');
    });

    it('ignores the regions around it without the option', async() =>
    {
        await login(BotOptionFlags.None);
        expect(bot.neighbours).toBeUndefined();
        expect(bot.currentRegion.clientEvents).toBe(bot.clientEvents);
        expect(bot.agent.localID).toBe(home.avatarID);
    });

    it('is a child agent there: a circuit and a handshake, no movement, camera or throttle', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => east.child && north.child);
        await until(() => bot.neighbours!.regions.every((r) => r.terrainComplete && r.objects.getNumberOfObjects() === 1));
        const [region] = bot.neighbours!.regions.filter((r) => r.regionName === 'East');
        expect([region.xCoordinate, region.yCoordinate]).toEqual([1001, 1000]);
        expect(region.regionHandle.toString()).toBe(east.handle.toString());
        expect(region.terrain[0][200]).toBeCloseTo(30 + 200 / 16, 1);
        expect(region.objects.getObjectByLocalID(7).region).toBe(region);
        for (const message of [Message.CompleteAgentMovement, Message.AgentUpdate, Message.AgentThrottle])
        {
            expect(east.count(message)).toBe(0);
        }
        await until(() => east.calls.some((c) => c.cap === 'EventQueueGet'));
        expect(bot.currentRegion.regionName).toBe('Home');
        expect(bot.agent.localID).toBe(home.avatarID);
    });

    it("keeps a neighbour's objects out of the bot's events, but not its chat", async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North' && bot.neighbours!.regions.every((r) => r.objects.getNumberOfObjects() === 1));
        const objects: string[] = [];
        const own: string[] = [];
        const chat: string[] = [];
        const [region] = bot.neighbours!.regions.filter((r) => r.regionName === 'East');
        bot.clientEvents.onNewObjectEvent.subscribe((e) => objects.push(e.objectID.toString()));
        region.clientEvents.onNewObjectEvent.subscribe((e) => own.push(e.objectID.toString()));
        bot.clientEvents.onNearbyChat.subscribe((e) => chat.push(e.message));
        east.add({ id: 8, uuid: 'bbbbbbbb-0000-4000-8000-000000000001', position: [1, 2, 3] });
        east.chat('over here', [1, 2, 3]);
        await until(() => chat.length === 1 && own.length === 1);
        expect(objects).toEqual([]);
        home.add({ id: 8, uuid: 'bbbbbbbb-0000-4000-8000-000000000002', position: [1, 2, 3] });
        await until(() => objects.length === 1);
    });

    it('crosses a border and back on the circuits it has', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        const crossed: RegionCrossedEvent[] = [];
        bot.clientEvents.onRegionCrossed.subscribe((e) => crossed.push(e));
        const from = bot.currentRegion;
        bot.agent.cameraCenter.x = 250;
        home.handOver(east, [1, 128, 31]);
        await until(() => crossed.length === 1);
        expect(crossed[0].from).toBe(from);
        expect(crossed[0].position?.x).toBe(1);
        expect(bot.currentRegion.regionName).toBe('East');
        expect(near()).toBe('Home,North');
        await until(() => bot.agent.localID === east.avatarID);
        // The camera hasn't moved in the world, and the new simulator hears of it.
        expect(bot.agent.cameraCenter.x).toBe(-6);
        await until(() => east.count(Message.AgentUpdate) > 0 && east.count(Message.AgentThrottle) > 0);
        expect((east.heard.find((m) => m.id === Message.AgentUpdate) as AgentUpdateMessage).AgentData.CameraCenter.x).toBe(-6);
        expect(east.count(Message.UseCircuitCode)).toBe(1);
        expect(east.seedRequests).toBe(1);

        home.kill(home.avatarID);
        east.handOver(home, [255, 128, 26]);
        await until(() => crossed.length === 2);
        expect(bot.currentRegion).toBe(from);
        await until(() => bot.agent.localID === home.avatarID);
        expect(near()).toBe('East,North');
        expect(home.count(Message.UseCircuitCode)).toBe(1);
    });

    it('keeps its avatar when a simulator kills it at a border, until it comes back as another object', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        home.handOver(east, [1, 128, 31]);
        await until(() => bot.currentRegion.regionName === 'East' && bot.agent.localID === east.avatarID);
        const first = east.avatarID;
        east.kill(first);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(bot.agent.localID).toBe(first);
        expect(bot.clientCommands.agent.getGameObject().ID).toBe(first);
        east.handOver(home, [255, 128, 26]);
        await until(() => bot.currentRegion.regionName === 'Home' && bot.agent.localID === home.avatarID);
        home.handOver(east, [1, 128, 31]);
        await until(() => bot.currentRegion.regionName === 'East' && bot.agent.localID === east.avatarID);
        expect(east.avatarID).not.toBe(first);
        expect(() => bot.currentRegion.objects.getObjectByLocalID(first)).toThrow();
        expect(bot.currentRegion.objects.getObjectByUUID(bot.agentID()).ID).toBe(east.avatarID);
    });

    it('drops its avatar in the region it left, but not one killed where it is about to go', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        const from = bot.currentRegion;
        home.handOver(east, [1, 128, 31]);
        await until(() => bot.currentRegion.regionName === 'East' && bot.agent.localID === east.avatarID);
        await until(() => from.objects.ownLocalID === 0);
        expect(bot.agent.localID).toBe(east.avatarID);

        // Home takes it back: its object, and a kill for it, come before we are told to go.
        home.placeAvatar([255, 128, 26]);
        const next = home.avatarID;
        await until(() => from.objects.ownLocalID === next);
        home.kill(next);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(from.objects.ownLocalID).toBe(next);
        expect(bot.agent.localID).toBe(east.avatarID);
    });

    it('crosses a border and back with neighbours off, and shows only the region it is in', async() =>
    {
        await login();
        move(home, [250, 128, 26]);
        await until(() => east.count(Message.UseCircuitCode) === 1);
        const crossed: RegionCrossedEvent[] = [];
        bot.clientEvents.onRegionCrossed.subscribe((e) => crossed.push(e));
        home.handOver(east, [1, 128, 31]);
        await until(() => crossed.length === 1);
        expect(bot.currentRegion.regionName).toBe('East');
        expect(near()).toBe('');
        expect(seen).toEqual(['-Home']);
        await until(() => bot.agent.localID === east.avatarID);
        expect(east.child).toBe(true);
        east.handOver(home, [255, 128, 26]);
        await until(() => crossed.length === 2 && bot.agent.localID === home.avatarID);
        expect(seen).toEqual(['-Home', '-East']);
        expect([home, east].map((s) => [s.count(Message.UseCircuitCode), s.count(Message.CloseCircuit)])).toEqual([[1, 0], [1, 0]]);
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        expect(east.count(Message.UseCircuitCode)).toBe(1);
    });

    it('has the region it left stop sending after a while with neighbours off, and can still go back', async() =>
    {
        await login();
        move(home, [250, 128, 26]);
        await until(() => east.count(Message.UseCircuitCode) === 1);
        const quiet = (): string => bot.neighbours!.quiet.map((r) => `${r.regionName}${r.handshakeFlags === undefined ? '' : ' sends'}`).sort().join(',');
        const later = (minutes: number): void => (bot.neighbours as unknown as { quieten(now: number): void }).quieten(Date.now() + minutes * 60000);
        home.handOver(east, [1, 128, 31]);
        await until(() => bot.agent.localID === east.avatarID && quiet() === 'Home sends');
        later(9);
        expect(quiet()).toBe('Home sends');
        const throttles = home.count(Message.AgentThrottle);
        later(11);
        later(12);
        await until(() => home.count(Message.AgentThrottle) === throttles + 1);
        const asked = home.heard.filter((m) => m.id === Message.AgentThrottle).at(-1) as AgentThrottleMessage;
        expect([0, 4, 8, 12, 16, 20, 24].reduce((sum, at) => sum + asked.Throttle.Throttles.readFloatLE(at), 0)).toBeCloseTo(8000, 0);
        east.handOver(home, [255, 128, 26]);
        await until(() => bot.currentRegion.regionName === 'Home' && bot.agent.localID === home.avatarID);
        await until(() => home.count(Message.AgentThrottle) === throttles + 2);
        expect([Message.UseCircuitCode, Message.CloseCircuit].map((id) => home.count(id))).toEqual([1, 0]);
    });

    it('leaves a neighbour its simulator disables, and one that is turned off', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        north.disable();
        await until(() => near() === 'East');
        bot.neighbours?.setOn(false);
        expect(near()).toBe('');
        // The connection stays: a simulator may not take the bot back once it is closed.
        await until(() => east.count(Message.AgentThrottle) === 1);
        expect(east.count(Message.CloseCircuit)).toBe(0);
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East' && east.count(Message.AgentThrottle) === 2);
        expect(east.count(Message.UseCircuitCode)).toBe(1);
        expect(north.count(Message.CloseCircuit)).toBe(0);
    });

    it('teleports to a neighbour on the circuit it has', async() =>
    {
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        const arrived: RegionArrivedEvent[] = [];
        bot.clientEvents.onRegionArrived.subscribe((e) => arrived.push(e));
        home.teleport(east, [100, 100, 40]);
        await until(() => arrived.length === 1);
        expect(bot.currentRegion.regionName).toBe('East');
        expect(arrived[0].position?.x).toBe(100);
        expect(east.count(Message.UseCircuitCode)).toBe(1);
        expect(near()).toBe('Home,North');
    });

    it('leaves its neighbours behind when it teleports far away', async() =>
    {
        const far = await grid.addSim('Far', 2000, 2000);
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'East,North');
        home.teleport(far, [100, 100, 40]);
        await until(() => bot.currentRegion.regionName === 'Far' && near() === '');
        await until(() => east.count(Message.CloseCircuit) === 1);
    });

    it('gives up on a neighbour that does not answer', async() =>
    {
        east.ignoreCircuits = true;
        await login();
        bot.neighbours?.setOn(true);
        await until(() => near() === 'North');
        bot.neighbours?.setOn(false);
        expect(near()).toBe('');
    });
});
