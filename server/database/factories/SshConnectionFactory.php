<?php

namespace Database\Factories;

use App\Models\SshConnection;
use App\Models\User;
use Illuminate\Database\Eloquent\Factories\Factory;

/** @extends Factory<SshConnection> */
class SshConnectionFactory extends Factory
{
    protected $model = SshConnection::class;

    public function definition(): array
    {
        return [
            'user_id' => User::factory(),
            'name' => fake()->words(2, true),
            'host' => fake()->ipv4(),
            'port' => 22,
            'login' => fake()->userName(),
            'password' => fake()->password(),
            'note' => null,
        ];
    }
}
