<?php

namespace Tests\Feature;

use App\Models\RdpConnection;
use App\Models\SshConnection;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class RdpConnectionTest extends TestCase
{
    use RefreshDatabase;

    public function test_crud_and_password_never_leaks(): void
    {
        $user = User::factory()->create();

        $conn = $this->actingAs($user)->postJson('/api/rdp-connections', [
            'name' => 'Офисный ПК',
            'host' => '192.168.1.50',
            'login' => 'admin',
            'domain' => 'CORP',
            'password' => 's3cret!',
        ])->assertCreated()->json('data');
        $this->assertSame('Офисный ПК', $conn['name']);
        $this->assertSame(3389, $conn['port']); // дефолт
        $this->assertArrayNotHasKey('password', $conn);
        $this->assertTrue($conn['has_password']);

        // поиск
        $found = $this->actingAs($user)->getJson('/api/rdp-connections?q=corp')->assertOk()->json('data');
        $this->assertCount(1, $found);
        $found = $this->actingAs($user)->getJson('/api/rdp-connections?q=zzz-none')->assertOk()->json('data');
        $this->assertCount(0, $found);

        // show
        $shown = $this->actingAs($user)->getJson("/api/rdp-connections/{$conn['id']}")->assertOk()->json('data');
        $this->assertSame('CORP', $shown['domain']);

        // правка без пароля — пароль не сбрасывается
        $this->actingAs($user)->putJson("/api/rdp-connections/{$conn['id']}", ['name' => 'x'])->assertOk();
        $this->assertSame('s3cret!', RdpConnection::find($conn['id'])->password);

        // явный сброс
        $this->actingAs($user)->putJson("/api/rdp-connections/{$conn['id']}", ['clear_password' => true])->assertOk();
        $this->assertNull(RdpConnection::find($conn['id'])->password);
        $this->assertFalse(RdpConnection::find($conn['id'])->has_password);

        // валидация
        $this->actingAs($user)->postJson('/api/rdp-connections', ['name' => 'x'])->assertUnprocessable();
        $this->actingAs($user)->postJson('/api/rdp-connections', [
            'name' => 'x', 'host' => 'h', 'login' => 'l', 'session_timeout' => 99999,
        ])->assertUnprocessable();
        $ok = $this->actingAs($user)->postJson('/api/rdp-connections', [
            'name' => 'x', 'host' => 'h', 'login' => 'l', 'session_timeout' => 60,
        ])->assertCreated()->json('data');
        $this->assertSame(60, $ok['session_timeout']);

        $this->actingAs($user)->deleteJson("/api/rdp-connections/{$conn['id']}")->assertOk();
        $this->assertDatabaseMissing('rdp_connections', ['id' => $conn['id']]);
    }

    public function test_foreign_user_has_no_access(): void
    {
        $owner = User::factory()->create();
        $other = User::factory()->create();
        $conn = RdpConnection::factory()->create(['user_id' => $owner->id]);

        $this->actingAs($other)->getJson('/api/rdp-connections')->assertOk()
            ->assertJsonCount(0, 'data');
        $this->actingAs($other)->putJson("/api/rdp-connections/{$conn->id}", ['name' => 'x'])->assertForbidden();
        $this->actingAs($other)->deleteJson("/api/rdp-connections/{$conn->id}")->assertForbidden();
        $this->actingAs($other)->postJson("/api/rdp-connections/{$conn->id}/session")->assertForbidden();
    }

    public function test_ticket_flow_kind_rdp_with_domain(): void
    {
        config(['services.terminal.internal_token' => 'test-token']);
        $user = User::factory()->create();
        $conn = RdpConnection::factory()->create([
            'user_id' => $user->id,
            'host' => '192.168.1.50',
            'login' => 'admin',
            'domain' => 'CORP',
            'password' => 'topsecret',
            'session_timeout' => 60,
        ]);

        $ticket = $this->actingAs($user)
            ->postJson("/api/rdp-connections/{$conn->id}/session")
            ->assertCreated()->json('ticket');

        // неверный токен — 401
        $this->getJson("/api/internal/terminal-tickets/{$ticket}")->assertUnauthorized();

        // redeem — kind=rdp, domain и пароль расшифрованы
        $creds = $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")->assertOk()->json();
        $this->assertSame('rdp', $creds['kind']);
        $this->assertSame('192.168.1.50', $creds['host']);
        $this->assertSame(3389, $creds['port']);
        $this->assertSame('admin', $creds['login']);
        $this->assertSame('CORP', $creds['domain']);
        $this->assertSame('topsecret', $creds['password']);
        $this->assertArrayNotHasKey('private_key', $creds);
        // персистентные сессии (v1.12.0): таймаут и id для ключа сессии моста
        $this->assertSame(60, $creds['session_timeout']);
        $this->assertSame($conn->id, $creds['connection_id']);

        // одноразовость
        $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")->assertGone();

        // password_override как у ssh
        $ticket2 = $this->actingAs($user)
            ->postJson("/api/rdp-connections/{$conn->id}/session", ['password' => 'manual'])
            ->assertCreated()->json('ticket');
        $creds2 = $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket2}")->assertOk()->json();
        $this->assertSame('manual', $creds2['password']);

        // ssh-тикет тоже несёт kind=ssh (регрессия развилки)
        $sshConn = SshConnection::factory()->create(['user_id' => $user->id]);
        $sshTicket = $this->actingAs($user)
            ->postJson("/api/ssh-connections/{$sshConn->id}/session")->assertCreated()->json('ticket');
        $sshCreds = $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$sshTicket}")->assertOk()->json();
        $this->assertSame('ssh', $sshCreds['kind']);
    }
}
