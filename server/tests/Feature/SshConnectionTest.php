<?php

namespace Tests\Feature;

use App\Models\SshConnection;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class SshConnectionTest extends TestCase
{
    use RefreshDatabase;

    public function test_crud_and_password_never_leaks(): void
    {
        $user = User::factory()->create();

        $conn = $this->actingAs($user)->postJson('/api/ssh-connections', [
            'name' => 'Прод',
            'host' => '10.0.0.5',
            'port' => 2222,
            'login' => 'root',
            'password' => 's3cret!',
        ])->assertCreated()->json('data');
        $this->assertSame('Прод', $conn['name']);
        $this->assertArrayNotHasKey('password', $conn);

        $list = $this->actingAs($user)->getJson('/api/ssh-connections')->assertOk()->json('data');
        $this->assertCount(1, $list);
        $this->assertArrayNotHasKey('password', $list[0]);
        $this->assertSame(2222, $list[0]['port']);

        // Поиск по хосту/логину
        $found = $this->actingAs($user)->getJson('/api/ssh-connections?q=10.0.0')->assertOk()->json('data');
        $this->assertCount(1, $found);
        $found = $this->actingAs($user)->getJson('/api/ssh-connections?q=zzz-none')->assertOk()->json('data');
        $this->assertCount(0, $found);

        // Правка без пароля — пароль не сбрасывается
        $this->actingAs($user)->putJson("/api/ssh-connections/{$conn['id']}", [
            'name' => 'Прод-2',
        ])->assertOk();
        $this->assertSame('s3cret!', SshConnection::find($conn['id'])->password);

        // Валидация
        $this->actingAs($user)->postJson('/api/ssh-connections', ['name' => 'x'])->assertUnprocessable();
        $this->actingAs($user)->postJson('/api/ssh-connections', [
            'name' => 'x', 'host' => 'h', 'login' => 'l', 'port' => 70000,
        ])->assertUnprocessable();

        $this->actingAs($user)->deleteJson("/api/ssh-connections/{$conn['id']}")->assertOk();
        $this->assertDatabaseMissing('ssh_connections', ['id' => $conn['id']]);
    }

    public function test_foreign_user_has_no_access(): void
    {
        $owner = User::factory()->create();
        $other = User::factory()->create();
        $conn = SshConnection::factory()->create(['user_id' => $owner->id]);

        $this->actingAs($other)->getJson('/api/ssh-connections')->assertOk()
            ->assertJsonCount(0, 'data');
        $this->actingAs($other)->putJson("/api/ssh-connections/{$conn->id}", ['name' => 'x'])->assertForbidden();
        $this->actingAs($other)->deleteJson("/api/ssh-connections/{$conn->id}")->assertForbidden();
        $this->actingAs($other)->postJson("/api/ssh-connections/{$conn->id}/session")->assertForbidden();
    }

    public function test_ticket_flow_redeem_one_time(): void
    {
        config(['services.terminal.internal_token' => 'test-token']);
        $user = User::factory()->create();
        $conn = SshConnection::factory()->create([
            'user_id' => $user->id,
            'host' => '192.168.1.10',
            'port' => 22,
            'login' => 'deploy',
            'password' => 'topsecret',
        ]);

        $ticket = $this->actingAs($user)
            ->postJson("/api/ssh-connections/{$conn->id}/session")
            ->assertCreated()->json('ticket');
        $this->assertSame(48, strlen($ticket));

        // Неверный токен — 401
        $this->getJson("/api/internal/terminal-tickets/{$ticket}")
            ->assertUnauthorized();
        $this->withHeader('X-Terminal-Token', 'wrong')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")
            ->assertUnauthorized();

        // Верный — креды расшифрованы, тикет погашен одноразово
        $creds = $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")
            ->assertOk()->json();
        $this->assertSame('192.168.1.10', $creds['host']);
        $this->assertSame(22, $creds['port']);
        $this->assertSame('deploy', $creds['login']);
        $this->assertSame('topsecret', $creds['password']);

        // Повторный redeem — 410
        $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")
            ->assertGone();

        // Несуществующий тикет — 410
        $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson('/api/internal/terminal-tickets/nope')
            ->assertGone();
    }

    public function test_ticket_expires(): void
    {
        config(['services.terminal.internal_token' => 'test-token']);
        $user = User::factory()->create();
        $conn = SshConnection::factory()->create(['user_id' => $user->id]);

        $ticket = $this->actingAs($user)
            ->postJson("/api/ssh-connections/{$conn->id}/session")
            ->assertCreated()->json('ticket');

        $this->travel(61)->seconds();
        $this->withHeader('X-Terminal-Token', 'test-token')
            ->getJson("/api/internal/terminal-tickets/{$ticket}")
            ->assertGone();
    }
}
