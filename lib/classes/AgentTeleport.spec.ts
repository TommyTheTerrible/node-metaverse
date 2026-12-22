import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './Agent';
import { ClientEvents } from './ClientEvents';
import type { Quaternion } from './Quaternion';
import { Vector3 } from './Vector3';

function bodyRotation(agent: Agent): Quaternion
{
    return (agent as unknown as { bodyRotation: Quaternion }).bodyRotation;
}

describe('Agent after a teleport', () =>
{
    beforeEach(() =>
    {
        vi.useFakeTimers();
    });

    afterEach(() =>
    {
        vi.useRealTimers();
    });

    it('keeps one AgentUpdate timer, however many regions it enters', () =>
    {
        const agent = new Agent(new ClientEvents());
        const send = vi.spyOn(agent, 'sendAgentUpdate').mockImplementation(() => undefined);
        agent.circuitActive();
        agent.circuitActive();
        agent.circuitActive();
        vi.advanceTimersByTime(3000);
        expect(send).toHaveBeenCalledTimes(3);
        agent.shutdown();
        vi.advanceTimersByTime(3000);
        expect(send).toHaveBeenCalledTimes(3);
    });

    it('faces along a direction', () =>
    {
        const agent = new Agent(new ClientEvents());
        agent.faceDirection(new Vector3([0, 1, 0.5]));
        const q = bodyRotation(agent);
        expect(q.z).toBeCloseTo(Math.SQRT1_2);
        expect(q.w).toBeCloseTo(Math.SQRT1_2);
    });

    it('keeps its facing when the direction has no horizontal part', () =>
    {
        const agent = new Agent(new ClientEvents());
        agent.faceDirection(new Vector3([0, 1, 0]));
        agent.faceDirection(new Vector3([0, 0, 0]));
        expect(bodyRotation(agent).z).toBeCloseTo(Math.SQRT1_2);
    });
});
